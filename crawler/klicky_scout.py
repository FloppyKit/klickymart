"""Honest swarm scout helpers for klicky-crawl request-freshness and scout.

Dry-run is the default: signed events are written locally and no relay write
socket is opened. Secrets are read by path only and never printed.
Kind 30425 is the freshness need (not 420). Kind 1426 is the fulfillment (not 421).
"""
from __future__ import annotations

import fcntl
import ipaddress
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import bip340  # noqa: E402
import egress  # noqa: E402
from kinds import KIND_SCOUT_FULFILLMENT, KIND_SCOUT_NEED, KIND_SITE, NS, STATUS_VALUES  # noqa: E402
from nostr_tags import tags_for, validate_domain  # noqa: E402
import publish_relay  # noqa: E402

SCOPES = {"basic", "checkout", "402", "offers"}
_DOMAIN_RE = re.compile(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_CTRL = re.compile(r"[\r\n\x00-\x1f]")
_HANDLED_CAP = 5000
_SKIP_BACKOFF_CAP = 5000
_DEFERRED_CAP = 200
_SINCE_OVERLAP_S = 600
_WORK_FEED_MAX_BYTES = 2 * 1024 * 1024
_WORK_FEED_MAX_DOMAINS = 100
_WORK_FEED_BUCKETS = {"conflict", "slack"}


class LockBusy(Exception):
    """Another scout already holds --lock-file."""


def _atomic_write_text(path: str, text: str) -> None:
    parent = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".km-tmp-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load_blocklist() -> set[str]:
    path = os.path.join(HERE, "gate_blocklist.json")
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, dict):
        raise ValueError("gate_blocklist.json is not an object")
    out = set()
    for key in raw:
        out.add(validate_domain(str(key).strip().lower()))
    return out


def exact_domain(raw: str) -> str:
    d = validate_domain(raw)
    if d.startswith("www.") or not _DOMAIN_RE.fullmatch(d):
        raise ValueError(f"not a canonical registrable domain: {raw!r}")
    if not egress.public_host(d):
        raise ValueError(f"domain blocked by egress guard: {d}")
    return d


def domain_safety(domain: str, blocklist: set[str]) -> str | None:
    """Return a skip reason, or None if the domain may be probed."""
    try:
        d = validate_domain(domain)
    except ValueError:
        return "invalid-domain"
    if d.startswith("www.") or not _DOMAIN_RE.fullmatch(d):
        return "invalid-domain"
    if d in blocklist:
        return "blocklist"
    if not egress.public_host(d):
        return "egress"
    return None


def scout_need_tags(domain: str, scope: str, reward: str | None, max_age_s: int | None) -> list[list[str]]:
    tags = [
        ["d", domain],
        ["L", NS],
        ["l", "scout-need", NS],
        ["r", domain],
        ["scope", scope],
    ]
    if reward:
        tags.append(["reward", reward])
    if max_age_s is not None:
        tags.append(["max_age_s", str(max_age_s)])
    return tags


def parse_reward(raw: str | None) -> str | None:
    if raw is None or raw == "":
        return None
    text = raw.strip()
    if not text or len(text) > 80 or _CTRL.search(text):
        raise ValueError("--reward must be printable text of at most 80 characters")
    return text


def parse_max_age(raw: int | None) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1 or raw > 10**9:
        raise ValueError("--max-age-s must be a positive integer")
    return raw


def parse_scope(raw: str | None) -> str:
    scope = (raw or "checkout").strip()
    if scope not in SCOPES:
        raise ValueError("--scope must be basic, checkout, 402, or offers")
    return scope


def _tag_map(tags: list) -> dict[str, list[list[str]]]:
    out: dict[str, list[list[str]]] = {}
    for t in tags or []:
        if isinstance(t, list) and t and isinstance(t[0], str):
            out.setdefault(t[0], []).append(t)
    return out


def parse_scout_need(ev: dict) -> dict | None:
    ok, _reason = bip340.verify_nostr_event(ev, KIND_SCOUT_NEED)
    if not ok:
        return None
    tags = _tag_map(ev.get("tags") or [])
    if not any(t[1] == NS for t in tags.get("L", []) if len(t) >= 2):
        return None
    if not any(len(t) >= 3 and t[1] == "scout-need" and t[2] == NS for t in tags.get("l", [])):
        return None
    ds = [t[1] for t in tags.get("d", []) if len(t) >= 2]
    rs = [t[1] for t in tags.get("r", []) if len(t) >= 2]
    if len(ds) != 1 or len(rs) != 1 or ds[0] != rs[0] or not _DOMAIN_RE.fullmatch(ds[0]) or ds[0].startswith("www."):
        return None
    scopes = [t[1] for t in tags.get("scope", []) if len(t) >= 2]
    if len(scopes) > 1 or (scopes and scopes[0] not in SCOPES):
        return None
    rewards = [t[1] for t in tags.get("reward", []) if len(t) >= 2]
    if len(rewards) > 1 or (rewards and (not rewards[0].strip() or len(rewards[0].strip()) > 80 or _CTRL.search(rewards[0]))):
        return None
    ages = [t[1] for t in tags.get("max_age_s", []) if len(t) >= 2]
    max_age = None
    if len(ages) > 1 or (ages and not re.fullmatch(r"[1-9][0-9]{0,8}", ages[0])):
        return None
    if ages:
        max_age = int(ages[0])
    return {
        "id": ev["id"],
        "pubkey": ev["pubkey"],
        "created_at": int(ev["created_at"]),
        "domain": ds[0],
        "scope": scopes[0] if scopes else "checkout",
        "reward": rewards[0].strip() if rewards else None,
        "max_age_s": max_age,
    }


def sign_event(seckey: bytes, kind: int, tags: list[list[str]], content: str, created_at: int | None) -> dict:
    ev = bip340.sign_nostr_event(seckey, kind, tags, content, created_at=created_at)
    ok, reason = bip340.verify_nostr_event(ev, kind)
    if not ok:
        raise RuntimeError(f"self-verify failed: {reason}")
    return ev


def fresh_need_event(seckey: bytes, domain: str, scope: str, reward: str | None, max_age_s: int | None, created_at: int | None) -> dict:
    content = f"freshness request for {domain}"
    return sign_event(seckey, KIND_SCOUT_NEED, scout_need_tags(domain, scope, reward, max_age_s), content, created_at)


def signable_record(rec: dict, domain: str, ua: str) -> dict:
    from url_redact import redact

    out = redact(dict(rec))
    out["d"] = domain
    out["ua"] = ua
    if not out.get("v"):
        out["v"] = "0.5-draft"
    if out.get("ts") is None:
        out["ts"] = int(time.time())
    status = out.get("status")
    if status not in STATUS_VALUES:
        fetch = out.get("fetch") if isinstance(out.get("fetch"), dict) else {}
        home = fetch.get("home")
        ar = out.get("ar") if isinstance(out.get("ar"), list) else []
        robots_wall = any(isinstance(x, dict) and x.get("at") == "robots" for x in ar)
        if home == 200:
            out["status"] = "crawled"
        elif robots_wall:
            out["status"] = "agents-not-welcome"
        else:
            out["status"] = "error"
    if out.get("tos") not in {"ok", "bans-automation", "unknown"}:
        out["tos"] = "unknown"
    return out


def observe_domain(domain: str, ua: str, ua_token: str, out_dir: str) -> dict:
    """Public-page observation via crawl.py. Honors robots.txt. No login, orders, or CAPTCHA solving."""
    import crawl as crawl_mod
    import ua as ua_mod
    from playwright.sync_api import sync_playwright

    ua_mod.UA = ua
    ua_mod.UA_TOKEN = ua_token
    crawl_mod.UA = ua
    crawl_mod.UA_TOKEN = ua_token
    ev_dir = os.path.join(out_dir, "evidence", domain)
    os.makedirs(ev_dir, exist_ok=True)
    site = {"d": domain, "url": f"https://{domain}/"}
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            rec = crawl_mod.crawl_site(browser, site, ev_dir)
        finally:
            browser.close()
    if not isinstance(rec, dict):
        raise RuntimeError("crawl returned no record")
    return signable_record(rec, domain, ua)


def fulfillment_event(seckey: bytes, scout_pk: str, need: dict, record_id: str, created_at: int | None) -> dict:
    domain = need["domain"]
    tags = [
        ["e", need["id"]],
        ["p", need["pubkey"]],
        ["a", f"{KIND_SITE}:{scout_pk}:{domain}"],
        ["a", f"{KIND_SCOUT_NEED}:{need['pubkey']}:{domain}"],
        ["d", domain],
        ["r", domain],
        ["L", NS],
        ["l", "scout-fulfillment", NS],
    ]
    # Reward is intentionally omitted: informational only, zero ranking weight.
    content = json.dumps(
        {"domain": domain, "need": need["id"], "record": record_id, "scope": need.get("scope") or "checkout"},
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return sign_event(seckey, KIND_SCOUT_FULFILLMENT, tags, content, created_at)


def load_state(path: str) -> dict:
    if not os.path.exists(path):
        return _blank_state()
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or data.get("v") != 1:
        raise ValueError("scout state file is not v1")
    data.setdefault("cooldown", {})
    data.setdefault("last_observation", {})
    if not isinstance(data.get("skip_backoff"), dict):
        data["skip_backoff"] = {}
    data.setdefault("needs_since", 0)
    data.setdefault("handled_need_ids", [])
    data.setdefault("deferred_needs", [])
    return data


def prune_skip_backoff(backoff: dict[str, Any] | None, now: int) -> dict[str, int]:
    """Drop expired skip_backoff entries (<= now) and cap size deterministically (oldest dropped)."""
    cleaned: dict[str, int] = {}
    if isinstance(backoff, dict):
        for raw_domain, raw_exp in backoff.items():
            if not isinstance(raw_domain, str) or isinstance(raw_exp, bool) or not isinstance(raw_exp, (int, float)):
                continue
            domain = raw_domain.strip().lower()
            exp = int(raw_exp)
            if not domain or exp <= now:
                continue
            prev = cleaned.get(domain)
            if prev is None or exp > prev:
                cleaned[domain] = exp
    if len(cleaned) > _SKIP_BACKOFF_CAP:
        kept = sorted(cleaned.items(), key=lambda kv: (-kv[1], kv[0]))[:_SKIP_BACKOFF_CAP]
        cleaned = dict(kept)
    return cleaned


def trim_handled(ids: list[str]) -> list[str]:
    """Insertion order, oldest first. Drop oldest when the cap is exceeded. Never sort by hex."""
    out: list[str] = []
    seen: set[str] = set()
    for raw in ids:
        item = str(raw)
        if not item or item in seen:
            continue
        seen.add(item)
        out.append(item)
    if len(out) > _HANDLED_CAP:
        out = out[-_HANDLED_CAP:]
    return out


def remember_handled(ids: list[str], need_id: str) -> list[str]:
    if need_id in ids:
        return ids
    ids.append(need_id)
    if len(ids) > _HANDLED_CAP:
        del ids[: len(ids) - _HANDLED_CAP]
    return ids


def save_state(path: str, state: dict, now: int | None = None) -> None:
    now_ts = int(time.time()) if now is None else int(now)
    state["handled_need_ids"] = trim_handled(list(state.get("handled_need_ids") or []))
    deferred = list(state.get("deferred_needs") or [])[-_DEFERRED_CAP:]
    state["deferred_needs"] = deferred
    state["skip_backoff"] = prune_skip_backoff(state.get("skip_backoff"), now_ts)
    _atomic_write_text(path, json.dumps(state, sort_keys=True, indent=2) + "\n")


def query_since(needs_since: int) -> int:
    since = int(needs_since or 0)
    if since > 0:
        return max(0, since - _SINCE_OVERLAP_S)
    return 0


def acquire_lock(path: str) -> int:
    """Non-blocking exclusive flock. The lock file is never unlinked."""
    parent = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(parent, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        raise LockBusy("lock busy") from None
    return fd


def load_allow(spec: str) -> list[str]:
    if os.path.isfile(spec):
        text = open(spec, "r", encoding="utf-8").read()
    elif os.path.sep in spec or spec.endswith((".txt", ".csv", ".list")):
        raise ValueError("--allow-requesters file not found")
    else:
        text = spec
    pubs: list[str] = []
    for line in text.splitlines():
        body = line.split("#", 1)[0]
        for tok in re.split(r"[\s,]+", body.strip()):
            if not tok:
                continue
            pk = bip340.parse_pubkey_hex(tok)
            if pk not in pubs:
                pubs.append(pk)
    if not pubs:
        raise ValueError("--allow-requesters is empty")
    return pubs


def load_domains(args) -> list[str]:
    raw: list[str] = []
    if getattr(args, "domains", None):
        raw.extend(x.strip() for x in args.domains.split(",") if x.strip())
    if getattr(args, "domains_file", None):
        with open(args.domains_file, "r", encoding="utf-8") as f:
            for line in f:
                body = line.split("#", 1)[0].strip()
                if body:
                    raw.append(body)
    out: list[str] = []
    for item in raw:
        if item not in out:
            out.append(item)
    return out


def scout_need_filter(since: int, authors: list[str] | None) -> dict:
    filt: dict[str, Any] = {"kinds": [KIND_SCOUT_NEED], "#L": [NS], "limit": 100, "since": int(since)}
    if authors:
        filt["authors"] = authors[:200]
    return filt


def _strip_query_token(url: str) -> str:
    sp = urllib.parse.urlsplit(url)
    if not sp.query:
        return url
    kept = []
    for part in sp.query.split("&"):
        name = part.split("=", 1)[0].lower()
        if name in {"token", "access_token", "auth"}:
            continue
        kept.append(part)
    return urllib.parse.urlunsplit((sp.scheme, sp.netloc, sp.path, "&".join(kept), ""))


def validate_work_feed_source(feed: str) -> tuple[bool, str]:
    """Validate --work-feed as either an existing local file path or a public https:// URL."""
    raw = (feed or "").strip()
    if not raw:
        raise ValueError("--work-feed must not be empty")
    sp = urllib.parse.urlsplit(raw)
    is_url = "://" in raw or (bool(sp.scheme) and len(sp.scheme) > 1)
    if is_url:
        if sp.scheme.lower() != "https":
            raise ValueError("--work-feed remote URL must use https://")
        if sp.username or sp.password:
            raise ValueError("--work-feed URL must not contain credentials")
        host = (sp.hostname or "").strip().lower().rstrip(".")
        if not host:
            raise ValueError("--work-feed URL must include a hostname")
        if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".lan", ".home.arpa")):
            raise ValueError("--work-feed host is not public")
        bare = host.strip("[]")
        try:
            ipaddress.ip_address(bare)
        except ValueError:
            pass
        else:
            if not egress._addr_public(bare):
                raise ValueError("--work-feed host is not public")
        return True, _strip_query_token(raw)
    path = os.path.expanduser(raw)
    if not os.path.isfile(path):
        raise ValueError("--work-feed file not found")
    try:
        with open(path, "rb"):
            pass
    except OSError:
        raise ValueError("--work-feed file is not readable") from None
    return False, path


def _read_token_file(token_file: str) -> str:
    raw_path = (token_file or "").strip()
    if not raw_path:
        raise ValueError("--token-file must be a readable file path")
    path = os.path.expanduser(raw_path)
    if not os.path.isfile(path):
        raise ValueError("--token-file must be a readable file path")
    try:
        with open(path, "r", encoding="utf-8") as f:
            token = f.read().strip()
    except OSError:
        raise ValueError("--token-file is not readable") from None
    if not token:
        raise ValueError("--token-file is empty")
    return token


class _SafeHttpsRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse non-HTTPS or private-IP redirects and strip Authorization across origins."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        sp_new = urllib.parse.urlsplit(resolved)
        if sp_new.scheme.lower() != "https" or sp_new.username or sp_new.password:
            raise egress.EgressRefused("work-feed redirect must be https:// without credentials")
        egress.egress_check(resolved)
        new_req = super().redirect_request(req, fp, code, msg, headers, resolved)
        if new_req is None:
            return None
        sp_old = urllib.parse.urlsplit(req.full_url)
        old_origin = (sp_old.scheme.lower(), (sp_old.hostname or "").lower(), sp_old.port or 443)
        new_origin = (sp_new.scheme.lower(), (sp_new.hostname or "").lower(), sp_new.port or 443)
        if old_origin != new_origin:
            new_req.remove_header("Authorization")
            new_req.headers.pop("Authorization", None)
            new_req.unredirected_hdrs.pop("Authorization", None)
        return new_req


def _open_work_feed_url(req: urllib.request.Request, timeout_s: float):
    opener = urllib.request.build_opener(_SafeHttpsRedirectHandler())
    return opener.open(req, timeout=timeout_s)


def load_work_feed_domains(
    feed: str,
    token_file: str | None = None,
    timeout_s: float = 15.0,
    max_domains: int = 100,
) -> list[str]:
    """Load up to max_domains (<=100) canonical domains from conflict/slack work-feed items."""
    is_remote, target = validate_work_feed_source(feed)
    token = _read_token_file(token_file) if token_file is not None else None
    cap = max(0, min(int(max_domains), _WORK_FEED_MAX_DOMAINS))
    if cap == 0:
        return []
    if not is_remote:
        with open(target, "rb") as f:
            raw_bytes = f.read(_WORK_FEED_MAX_BYTES + 1)
        if len(raw_bytes) > _WORK_FEED_MAX_BYTES:
            raise ValueError("work feed exceeds size cap")
        text = raw_bytes.decode("utf-8", "replace")
    else:
        egress.egress_check(target)
        req = urllib.request.Request(target, headers={"Accept": "application/x-ndjson"})
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with _open_work_feed_url(req, timeout_s=float(timeout_s)) as resp:
                raw_bytes = resp.read(_WORK_FEED_MAX_BYTES + 1)
        except Exception as exc:
            raise RuntimeError(f"work feed fetch failed: {type(exc).__name__}") from None
        finally:
            token = None
        if len(raw_bytes) > _WORK_FEED_MAX_BYTES:
            raise RuntimeError("work feed exceeds size cap")
        text = raw_bytes.decode("utf-8", "replace")

    conflicts: list[str] = []
    slacks: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        bucket = obj.get("bucket")
        if bucket not in _WORK_FEED_BUCKETS:
            continue
        raw_domain = obj.get("domain")
        if not isinstance(raw_domain, str):
            continue
        try:
            domain = validate_domain(raw_domain)
        except ValueError:
            continue
        if domain.startswith("www.") or not _DOMAIN_RE.fullmatch(domain):
            continue
        if bucket == "conflict":
            conflicts.append(domain)
        else:
            slacks.append(domain)

    out: list[str] = []
    seen: set[str] = set()
    for domain in conflicts + slacks:
        if domain in seen:
            continue
        seen.add(domain)
        out.append(domain)
        if len(out) >= cap:
            break
    return out


def _blank_state() -> dict:
    return {
        "v": 1,
        "cooldown": {},
        "last_observation": {},
        "skip_backoff": {},
        "needs_since": 0,
        "handled_need_ids": [],
        "deferred_needs": [],
    }


def _job_sort_key(job: dict) -> tuple:
    if job.get("id"):
        return (0, int(job.get("created_at") or 0), job["domain"])
    tier = int(job.get("_tier", 2))
    if tier == 1:
        return (1, int(job.get("_seq", 0)), job["domain"])
    return (2, int(job.get("created_at") or 0), job["domain"])


def run_cycle(args, seckey: bytes, scout_pk: str, ua: str, ua_token: str, blocklist: set[str]) -> tuple[int, dict]:
    now = int(time.time())
    state_path = args.state or os.path.join(args.out_dir, "scout-state.json")
    state = load_state(state_path)
    skip_backoff = state.setdefault("skip_backoff", {})
    egress_backoff_s = int(getattr(args, "egress_backoff_s", 86400))
    handled = trim_handled(list(state.get("handled_need_ids") or []))
    needs_since = int(state.get("needs_since") or 0)
    allow = load_allow(args.allow_requesters) if args.allow_requesters else None
    authors = allow[:200] if allow else None
    fetched: list[dict] = []
    if args.watch_needs:
        for relay in args.relay or []:
            try:
                batch = publish_relay.fetch_events(
                    relay,
                    scout_need_filter(query_since(needs_since), authors),
                    timeout_s=args.timeout,
                    max_events=100,
                )
            except Exception as e:
                print(f"skip relay: {type(e).__name__}", file=sys.stderr)
                continue
            for ev in batch:
                parsed = parse_scout_need(ev)
                if not parsed or parsed["id"] in handled:
                    continue
                if allow is not None and parsed["pubkey"] not in set(allow):
                    remember_handled(handled, parsed["id"])
                    continue
                fetched.append(parsed)
                needs_since = max(needs_since, parsed["created_at"])
    jobs: dict[str, dict] = {}
    for item in list(state.get("deferred_needs") or []) + fetched:
        cur = jobs.get(item["domain"])
        if cur is None or int(item.get("created_at") or 0) < int(cur.get("created_at") or 0):
            jobs[item["domain"]] = item
    freshness_s = int(args.freshness_days) * 86400
    work_feed = getattr(args, "work_feed", None)
    if work_feed:
        try:
            wf_domains = load_work_feed_domains(
                work_feed,
                token_file=getattr(args, "token_file", None),
                timeout_s=args.timeout,
            )
        except Exception as e:
            print(f"skip work-feed: {type(e).__name__}", file=sys.stderr)
            wf_domains = []
        for idx, domain in enumerate(wf_domains):
            if domain in jobs:
                continue
            last = int((state.get("last_observation") or {}).get(domain) or 0)
            if last and now - last < freshness_s:
                continue
            jobs[domain] = {
                "domain": domain,
                "id": None,
                "pubkey": None,
                "created_at": now,
                "scope": "checkout",
                "_tier": 1,
                "_seq": idx,
            }
    for domain in load_domains(args):
        if domain in jobs:
            continue
        last = int((state.get("last_observation") or {}).get(domain) or 0)
        if last and now - last < freshness_s:
            continue
        jobs[domain] = {
            "domain": domain,
            "id": None,
            "pubkey": None,
            "created_at": now,
            "scope": "checkout",
            "_tier": 2,
            "_seq": 0,
        }

    ordered = sorted(jobs.values(), key=_job_sort_key)
    selected: list[dict] = []
    deferred: list[dict] = []
    skipped: list[dict] = []
    for job in ordered:
        domain = job["domain"]
        if not job.get("id"):
            raw_exp = skip_backoff.get(domain)
            backoff_until = int(raw_exp) if isinstance(raw_exp, (int, float)) and not isinstance(raw_exp, bool) else 0
            if backoff_until > now:
                skipped.append({"domain": domain, "reason": "backoff"})
                continue
        reason = domain_safety(domain, blocklist)
        if reason:
            if reason == "egress":
                skip_backoff[domain] = now + egress_backoff_s
            skipped.append({"domain": domain, "reason": reason})
            if job.get("id"):
                remember_handled(handled, job["id"])
            continue
        cooled = int((state.get("cooldown") or {}).get(domain) or 0)
        if cooled and now - cooled < int(args.domain_cooldown_s):
            skipped.append({"domain": domain, "reason": "cooldown"})
            if job.get("id"):
                deferred.append(job)
            continue
        if len(selected) >= int(getattr(args, "max_domains_per_cycle", 20)):
            if job.get("id"):
                deferred.append(job)
            continue
        selected.append(job)

    events: list[dict] = []
    observed: list[str] = []
    for job in selected:
        domain = job["domain"]
        try:
            rec = observe_domain(domain, ua, ua_token, args.out_dir)
            rec = signable_record(rec, domain, ua)
            tags = tags_for(rec)
            content = json.dumps(rec, ensure_ascii=False, separators=(",", ":"))
            record_ev = sign_event(seckey, KIND_SITE, tags, content, args.created_at)
        except Exception as e:
            state.setdefault("cooldown", {})[domain] = now
            raw_prev = skip_backoff.get(domain)
            prev_ts = int(raw_prev) if isinstance(raw_prev, (int, float)) and not isinstance(raw_prev, bool) else 0
            skip_backoff[domain] = max(prev_ts, now + int(args.domain_cooldown_s))
            skipped.append({"domain": domain, "reason": f"observation:{type(e).__name__}"})
            if job.get("id"):
                deferred.append(job)
            continue
        events.append(record_ev)
        if job.get("id"):
            events.append(fulfillment_event(seckey, scout_pk, job, record_ev["id"], args.created_at))
            remember_handled(handled, job["id"])
        state.setdefault("cooldown", {})[domain] = now
        state.setdefault("last_observation", {})[domain] = now
        observed.append(domain)

    os.makedirs(args.out_dir, exist_ok=True)
    out_events = os.path.join(args.out_dir, "events.ndjson")
    if events:
        _atomic_write_text(out_events, "".join(json.dumps(ev, ensure_ascii=False, separators=(",", ":")) + "\n" for ev in events))
    # Cooldowns hit disk before any relay write so a crash mid-publish cannot re-crawl the same shop.
    save_state(state_path, state, now=now)
    published = 0
    failed = 0
    if args.publish and events:
        for ev in events:
            ok_any = False
            for relay in args.relay or []:
                try:
                    if publish_relay._ws_publish(relay, ev, timeout=args.timeout):
                        ok_any = True
                except Exception:
                    continue
            if ok_any:
                published += 1
            else:
                failed += 1
    state["handled_need_ids"] = handled
    state["deferred_needs"] = deferred
    state["needs_since"] = needs_since
    save_state(state_path, state, now=now)
    summary = {
        "mode": "publish" if args.publish else "dry-run",
        "observed": observed,
        "skipped": skipped,
        "events": len(events),
        "out": out_events if events else None,
        "published": published,
        "failed": failed,
        "state": state_path,
    }
    print(json.dumps(summary, ensure_ascii=False))
    return (0 if failed == 0 else 1), summary


def cmd_request_freshness(args) -> int:
    from klicky_crawl import read_secret_from_path, resolve_key_path

    domain = exact_domain(args.domain.strip().lower())
    if domain in load_blocklist():
        raise ValueError(f"domain is blocklisted: {domain}")
    scope = parse_scope(args.scope)
    reward = parse_reward(args.reward)
    max_age = parse_max_age(args.max_age_s)
    relays = [publish_relay.validate_relay_url(r) for r in (args.relay or [])]
    if args.publish and not relays:
        raise ValueError("--publish requires at least one --relay")
    key_path = resolve_key_path(args.key_file)
    seckey = read_secret_from_path(key_path)
    try:
        ev = fresh_need_event(seckey, domain, scope, reward, max_age, args.created_at)
    finally:
        seckey = b""
    if args.out:
        _atomic_write_text(args.out, json.dumps(ev, ensure_ascii=False, separators=(",", ":")) + "\n")
    if not args.publish:
        print(json.dumps({"mode": "dry-run", "id": ev["id"], "kind": ev["kind"], "domain": domain, "out": args.out, "event": ev if not args.out else None}))
        return 0
    failed = 0
    for relay in relays:
        try:
            if not publish_relay._ws_publish(relay, ev, timeout=args.timeout):
                failed += 1
        except Exception:
            failed += 1
    print(json.dumps({"mode": "publish", "id": ev["id"], "kind": ev["kind"], "domain": domain, "failed": failed}))
    return 0 if failed == 0 else 1


def cmd_scout(args) -> int:
    from klicky_crawl import build_operator_ua, read_secret_from_path, resolve_key_path

    if not args.once and args.interval_s is None:
        raise ValueError("pass --once or --interval-s")
    if args.interval_s is not None and int(args.interval_s) < 30:
        raise ValueError("--interval-s must be at least 30")
    if not args.watch_needs and not args.domains and not args.domains_file and not getattr(args, "work_feed", None):
        raise ValueError("pass --watch-needs, --work-feed, and/or --domains/--domains-file")
    if not args.out_dir:
        raise ValueError("--out-dir is required")
    if int(args.max_domains_per_cycle) < 1 or int(args.max_domains_per_cycle) > 100:
        raise ValueError("--max-domains-per-cycle must be 1..100")
    if int(args.domain_cooldown_s) < 60:
        raise ValueError("--domain-cooldown-s must be at least 60")
    egress_backoff_s = int(getattr(args, "egress_backoff_s", 86400))
    if egress_backoff_s < 3600 or egress_backoff_s > 604800:
        raise ValueError("--egress-backoff-s must be 3600..604800")
    if int(args.freshness_days) < 1 or int(args.freshness_days) > 3650:
        raise ValueError("--freshness-days must be 1..3650")
    if getattr(args, "work_feed", None) is not None:
        validate_work_feed_source(args.work_feed)
    if getattr(args, "token_file", None) is not None:
        _read_token_file(args.token_file)
    relays = [publish_relay.validate_relay_url(r) for r in (args.relay or [])]
    args.relay = relays
    if args.watch_needs and not relays:
        raise ValueError("--watch-needs requires at least one --relay")
    if args.publish and not relays:
        raise ValueError("--publish requires at least one --relay")
    ua, ua_token = build_operator_ua(args.agent_name, args.contact)
    key_path = resolve_key_path(args.key_file)
    blocklist = load_blocklist()
    state_path = args.state or os.path.join(args.out_dir, "scout-state.json")
    lock_path = args.lock_file or (state_path + ".lock")
    try:
        lock_fd = acquire_lock(lock_path)
    except LockBusy:
        if getattr(args, "json", False):
            print(json.dumps({"ok": False, "error": "lock busy", "exit": 3}))
        else:
            print("error: lock busy", file=sys.stderr)
        return 3
    try:
        seckey = read_secret_from_path(key_path)
        try:
            scout_pk = bip340.xonly_pubkey(seckey).hex()
            if args.once or args.interval_s is None:
                rc, _summary = run_cycle(args, seckey, scout_pk, ua, ua_token, blocklist)
                return rc
            while True:
                rc, _summary = run_cycle(args, seckey, scout_pk, ua, ua_token, blocklist)
                if rc != 0:
                    return rc
                time.sleep(int(args.interval_s))
        finally:
            seckey = b""
    finally:
        os.close(lock_fd)
