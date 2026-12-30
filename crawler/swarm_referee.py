#!/usr/bin/env python3
"""FloppyKit slack and referee runner. Separate from legacy spotcheck.py.

Reads GET /submit/swarm-work.ndjson (or a local NDJSON file), probes public pages
honestly, and writes records.jsonl plus referee-report.json. A proposed NIP-51
kind 30000 trust-list edit is draft-only: this process never signs and never publishes.

Token: --token-file or $KM_INGEST_TOKEN. A raw token on the command line is refused
and is never printed. Query-string tokens are ignored and never logged.

Default mode is dry-run. Pass --probe to fetch. Live probes reuse gate.py, egress.py,
crawl.py (via klicky_scout.observe_domain) and checkout_probe.py. robots.txt is honored.
No CAPTCHA bypass, no login, no order submit.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Callable

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

HUMAN_REVIEW = "HUMAN_REVIEW_REQUIRED: proposed trust-list update drafted; NOT signed or published"
MAX_FEED_BYTES = 1_000_000
BUCKET_ORDER = {"conflict": 0, "spotcheck": 1, "slack": 2}
FACT_FIELDS = ("status", "guest", "first_blocker", "bolt11_no_browser", "co")
_SECRET_KEYS = {"token", "authorization", "secret", "nsec", "password", "sig"}

Probe = Callable[[str, str], dict]


def _guest(value: Any) -> bool | None:
    if value is True or value == 1:
        return True
    if value is False or value == 0:
        return False
    return None


def _co(value: Any) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value


def facts_of(obj: dict | None) -> dict:
    src = obj or {}
    nested = src.get("facts") if isinstance(src.get("facts"), dict) else None
    claimed = src.get("claimed") if isinstance(src.get("claimed"), dict) else None
    base = nested or claimed or src
    blocker = base.get("first_blocker")
    if blocker is None and isinstance(base.get("checkout_map"), dict):
        fb = base["checkout_map"].get("first_blocker") or {}
        if isinstance(fb, dict):
            blocker = fb.get("kind")
    bolt = base.get("bolt11_no_browser")
    if isinstance(bolt, dict):
        bolt = bolt.get("verified")
    return {
        "status": base.get("status") if isinstance(base.get("status"), str) else None,
        "guest": _guest(base.get("guest")),
        "first_blocker": blocker if isinstance(blocker, str) and blocker.strip() else None,
        "bolt11_no_browser": bolt if isinstance(bolt, bool) else None,
        "co": _co(base.get("co")),
    }


def fact_diffs(claimed: dict, observed: dict) -> list[dict]:
    diffs = []
    for field in FACT_FIELDS:
        left = claimed.get(field)
        right = observed.get(field) if field in observed else facts_of(observed).get(field)
        if field == "guest":
            left, right = _guest(left), _guest(right)
        if field == "co":
            left, right = _co(left), _co(right)
            if left is None or right is None:
                continue
            if abs(left - right) >= 2:
                diffs.append({"field": field, "claimed": left, "observed": right})
            continue
        if left is None or right is None or left == right:
            continue
        diffs.append({"field": field, "claimed": left, "observed": right})
    return diffs


def severe_contradiction(claimed: dict, observed: dict) -> bool:
    """Claiming guest checkout on a crawled store that is robots-disallowed or a hard login wall."""
    if _guest(claimed.get("guest")) is not True or claimed.get("status") != "crawled":
        return False
    return bool(observed.get("robots_disallow") or observed.get("login_wall"))


def judge(claimed: dict, observed: dict) -> tuple[str, list[dict], bool]:
    severe = severe_contradiction(claimed, observed)
    if observed.get("unreachable") and not severe:
        return "unreachable_now", [], False
    diffs = fact_diffs(claimed, observed)
    if severe and not diffs:
        observed_as = "robots-disallow" if observed.get("robots_disallow") else "login-wall"
        diffs.append({"field": "reachability", "claimed": "crawled+guest", "observed": observed_as})
    if diffs or severe:
        return "factual_mismatch", diffs, severe or False
    name_c, name_o = claimed.get("name"), observed.get("name")
    if observed.get("minor_drift") is True or (isinstance(name_c, str) and isinstance(name_o, str) and name_c != name_o):
        return "minor_drift", [], False
    return "agree", [], False


def _scrub(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {k: _scrub(v) for k, v in obj.items() if str(k).lower() not in _SECRET_KEYS}
    if isinstance(obj, list):
        return [_scrub(v) for v in obj]
    return obj


def parse_feed(text: str) -> list[dict]:
    items = []
    for line in text.splitlines():
        raw = line.strip()
        if not raw or raw.startswith("#"):
            continue
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and isinstance(obj.get("domain"), str) and obj.get("bucket") in BUCKET_ORDER:
            items.append(obj)
    return items


def prioritize(items: list[dict], limit: int) -> list[dict]:
    ranked = sorted(enumerate(items), key=lambda pair: (BUCKET_ORDER[pair[1]["bucket"]], pair[0]))
    seen: set[str] = set()
    out = []
    for _, item in ranked:
        domain = item["domain"].strip().lower()
        if domain in seen:
            continue
        seen.add(domain)
        out.append(item)
        if len(out) >= limit:
            break
    return out


def _claimed_for(item: dict) -> list[tuple[str | None, str | None, dict]]:
    """(pubkey, event_id, facts) for each swarm author the observation is judged against."""
    if item.get("bucket") == "slack":
        return []
    authors = item.get("authors")
    if isinstance(authors, list) and authors:
        out = []
        for author in authors:
            if not isinstance(author, dict):
                continue
            facts = facts_of(author)
            out.append((author.get("pubkey"), author.get("id"), facts))
        return out
    facts = facts_of(item.get("claimed") if isinstance(item.get("claimed"), dict) else item)
    pubkey = item.get("target_pubkey")
    event_id = item.get("target_event_id")
    if pubkey or any(facts.get(k) is not None for k in FACT_FIELDS):
        return [(pubkey, event_id, facts)]
    return []


def _record_line(domain: str, observed: dict) -> dict:
    rec = observed.get("record") if isinstance(observed.get("record"), dict) else {}
    line = _scrub(dict(rec))
    line["d"] = domain
    line["status"] = observed.get("status") or line.get("status") or "error"
    line.setdefault("ts", int(time.time()))
    line["source"] = "swarm-referee"
    line["signed"] = False
    line["published"] = False
    return line


def _load_trust_list(path: str | None) -> tuple[str, list[str]]:
    if not path:
        return "swarm-trusted", []
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("trust list JSON must be an object")
    d = "swarm-trusted"
    pubkeys: list[str] = []
    if isinstance(data.get("tags"), list):
        for tag in data["tags"]:
            if not isinstance(tag, list) or len(tag) < 2:
                continue
            if tag[0] == "d" and isinstance(tag[1], str):
                d = tag[1]
            if tag[0] == "p" and isinstance(tag[1], str) and len(tag[1]) == 64:
                pk = tag[1].lower()
                if pk not in pubkeys:
                    pubkeys.append(pk)
    else:
        if isinstance(data.get("d"), str) and data["d"].strip():
            d = data["d"].strip()
        for raw in data.get("pubkeys") or []:
            if isinstance(raw, str) and len(raw.strip()) == 64:
                pk = raw.strip().lower()
                if pk not in pubkeys:
                    pubkeys.append(pk)
    return d, pubkeys


def draft_trust_update(d: str, current: list[str], flagged: dict[str, list[dict]]) -> dict:
    remove = sorted(flagged)
    remaining = [pk for pk in current if pk not in flagged]
    tags = [["d", d], ["L", "klickymart"]]
    for pk in remaining:
        tags.append(["p", pk])
    return {
        "draft": True,
        "signed": False,
        "published": False,
        "kind": 30000,
        "human_review_required": HUMAN_REVIEW,
        "remove": remove,
        "evidence": [{"pubkey": pk, "items": flagged[pk]} for pk in remove],
        "proposed_event": {
            "kind": 30000,
            "content": "unsigned draft removal; not signed; not published",
            "tags": tags,
            "complete": bool(current),
        },
    }


def _record_of(observed: dict) -> dict:
    rec = observed.get("record")
    return rec if isinstance(rec, dict) else observed


def _http_status(observed: dict) -> int | None:
    rec = _record_of(observed)
    fetch = rec.get("fetch") if isinstance(rec.get("fetch"), dict) else None
    if fetch is None and isinstance(observed.get("fetch"), dict):
        fetch = observed["fetch"]
    if not isinstance(fetch, dict) or "home" not in fetch:
        return None
    home = fetch.get("home")
    if isinstance(home, bool) or home is None:
        return None
    if isinstance(home, int):
        return home
    if isinstance(home, str) and home.strip().isdigit():
        return int(home.strip())
    return None


def _robots_rule_matched(observed: dict) -> str | None:
    rec = _record_of(observed)
    ar = rec.get("ar") if isinstance(rec.get("ar"), list) else observed.get("ar") if isinstance(observed.get("ar"), list) else []
    for item in ar:
        if not isinstance(item, dict) or item.get("at") != "robots":
            continue
        for key in ("n", "q", "rule"):
            val = item.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    for text in (observed.get("gate_refused"), observed.get("reason"), rec.get("gate_refused")):
        if isinstance(text, str) and "robots" in text.lower() and text.strip():
            return text.strip()
    return None


def _evidence_snippet(observed: dict, redactor: _Redactor) -> str | None:
    rec = _record_of(observed)
    parts: list[str] = []
    ar = rec.get("ar") if isinstance(rec.get("ar"), list) else observed.get("ar") if isinstance(observed.get("ar"), list) else []
    for item in ar:
        if not isinstance(item, dict):
            continue
        for key in ("n", "q"):
            if isinstance(item.get(key), str) and item[key].strip():
                parts.append(item[key].strip())
    for src in (observed, rec):
        for key in ("checkout_note", "note", "gate_refused", "reason"):
            val = src.get(key)
            if isinstance(val, str) and val.strip():
                parts.append(val.strip())
    if not parts:
        return None
    text = " ".join(parts)
    text = "".join(ch for ch in text if ch == "\t" or ord(ch) >= 32)
    text = redactor(text).strip()
    if not text:
        return None
    return text[:240]


def probe_evidence(observed: dict, redactor: _Redactor | None = None) -> dict:
    scrub = redactor or _Redactor()
    return {
        "http_status": _http_status(observed),
        "robots_rule_matched": _robots_rule_matched(observed),
        "evidence_snippet": _evidence_snippet(observed, scrub),
    }


def run_referee(
    items: list[dict],
    probe: Probe | None,
    out_dir: str,
    *,
    limit: int = 30,
    trust_list: tuple[str, list[str]] | None = None,
    probing: bool = True,
    announce: bool = True,
    redactor: _Redactor | None = None,
) -> dict:
    os.makedirs(out_dir, exist_ok=True)
    chosen = prioritize(items, max(1, limit))
    d_tag, current = trust_list if trust_list is not None else ("swarm-trusted", [])
    report_items = []
    records = []
    by_pubkey: dict[str, dict[str, int]] = {}
    flagged: dict[str, list[dict]] = {}

    def bump(pubkey: str | None, key: str) -> None:
        if not pubkey:
            return
        row = by_pubkey.setdefault(pubkey, {"checked": 0, "agreed": 0, "factual_mismatches": 0, "severe": 0})
        row[key] = row.get(key, 0) + 1

    for item in chosen:
        domain = item["domain"].strip().lower()
        observed: dict = {"unreachable": True, "status": "error", "urls": []}
        if probing and probe is not None:
            observed = probe(domain, out_dir) or observed
            records.append(_record_line(domain, observed))
        targets = _claimed_for(item)
        evidence = probe_evidence(observed, redactor) if probing else None
        if item.get("bucket") == "slack" or not targets:
            row = {
                "domain": domain,
                "bucket": item.get("bucket"),
                "verdict": "observed_only" if probing else "not_probed",
                "diffs": [],
                "severe": False,
                "observed_urls": list(observed.get("urls") or []),
            }
            if evidence is not None:
                row["observed"] = evidence
            report_items.append(row)
            continue
        author_verdicts = []
        worst = "agree"
        rank = {"agree": 0, "minor_drift": 1, "unreachable_now": 2, "factual_mismatch": 3, "not_probed": 0}
        for pubkey, event_id, claimed in targets:
            if not probing:
                verdict, diffs, severe = "not_probed", [], False
            else:
                verdict, diffs, severe = judge(claimed, observed)
            author_verdicts.append({
                "pubkey": pubkey,
                "event_id": event_id,
                "verdict": verdict,
                "diffs": diffs,
                "severe": severe,
            })
            if pubkey:
                bump(pubkey, "checked")
                if verdict == "agree":
                    bump(pubkey, "agreed")
                if verdict == "factual_mismatch":
                    bump(pubkey, "factual_mismatches")
                if severe:
                    bump(pubkey, "severe")
                    flagged.setdefault(pubkey, []).append({
                        "domain": domain, "event_id": event_id, "verdict": verdict, "diffs": diffs, "severe": True,
                        "observed_urls": list(observed.get("urls") or []),
                    })
                elif verdict == "factual_mismatch":
                    flagged.setdefault(pubkey, []).append({
                        "domain": domain, "event_id": event_id, "verdict": verdict, "diffs": diffs, "severe": False,
                        "observed_urls": list(observed.get("urls") or []),
                    })
            if rank.get(verdict, 0) >= rank.get(worst, 0):
                worst = verdict
        row = {
            "domain": domain,
            "bucket": item.get("bucket"),
            "verdict": worst if probing else "not_probed",
            "authors": author_verdicts,
            "diffs": [d for row in author_verdicts for d in row["diffs"]],
            "severe": any(row["severe"] for row in author_verdicts),
            "observed_urls": list(observed.get("urls") or []),
        }
        if evidence is not None:
            row["observed"] = evidence
        report_items.append(row)

    # A pubkey is proposed for removal only at >= 2 factual mismatches or >= 1 severe contradiction.
    remove_now = {}
    for pubkey, evidence in flagged.items():
        mismatches = by_pubkey.get(pubkey, {}).get("factual_mismatches", 0)
        severe_n = by_pubkey.get(pubkey, {}).get("severe", 0)
        if mismatches >= 2 or severe_n >= 1:
            remove_now[pubkey] = evidence

    report = {
        "mode": "probe" if probing else "dry-run",
        "signed": False,
        "published": False,
        "numeric_reputation_score": None,
        "order": [item["domain"].strip().lower() for item in chosen],
        "items": report_items,
        "by_pubkey": by_pubkey,
        "trust_list_drafted": bool(remove_now),
    }
    report_path = os.path.join(out_dir, "referee-report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, sort_keys=True)
        f.write("\n")
    if probing:
        with open(os.path.join(out_dir, "records.jsonl"), "w", encoding="utf-8") as f:
            for line in records:
                f.write(json.dumps(line, sort_keys=True) + "\n")
    draft_path = os.path.join(out_dir, "proposed-trust-list-update.json")
    if remove_now:
        draft = draft_trust_update(d_tag, current, remove_now)
        with open(draft_path, "w", encoding="utf-8") as f:
            json.dump(draft, f, indent=2, sort_keys=True)
            f.write("\n")
        if announce:
            print(HUMAN_REVIEW)
    elif os.path.exists(draft_path):
        os.remove(draft_path)
    return report


def live_probe(domain: str, out_dir: str) -> dict:
    """Public-page probe. Not used by tests. Honors gate + egress before any crawl."""
    import egress
    import gate

    url = f"https://{domain}/"
    try:
        egress.egress_check(url)
    except egress.EgressRefused:
        return {"domain": domain, "unreachable": True, "status": "error", "urls": [url], "reason": "egress"}
    if not egress.public_host(domain):
        return {"domain": domain, "unreachable": True, "status": "error", "urls": [url], "reason": "egress"}
    try:
        gate.check(url, purpose="page")
    except gate.GateRefused as exc:
        text = str(exc)
        lowered = text.lower()
        robots = "robots" in lowered
        login = "login" in lowered
        rule = text.split(":", 1)[-1].strip() if robots else None
        return {
            "domain": domain,
            "unreachable": not robots and not login,
            "robots_disallow": robots,
            "login_wall": login,
            "status": "agents-not-welcome" if robots else "error",
            "urls": [url],
            "gate_refused": text,
            "record": {
                "d": domain,
                "status": "agents-not-welcome" if robots else "error",
                "ar": [{"at": "robots", "n": rule}] if robots and rule else [],
                "fetch": {"home": None},
            },
        }
    try:
        import klicky_scout
        from ua import UA, UA_TOKEN
        rec = klicky_scout.observe_domain(domain, UA, UA_TOKEN, out_dir)
    except Exception as exc:
        return {"domain": domain, "unreachable": True, "status": "error", "urls": [url], "reason": type(exc).__name__}
    observed = _observation_from_record(rec, [url])
    try:
        observed = _merge_checkout(observed, domain, out_dir)
    except Exception:
        pass
    return observed


def _observation_from_record(rec: dict, urls: list[str]) -> dict:
    facts = facts_of(rec)
    ar = rec.get("ar") if isinstance(rec.get("ar"), list) else []
    robots = any(isinstance(x, dict) and x.get("at") == "robots" for x in ar)
    login = facts.get("first_blocker") == "login-wall"
    return {
        "domain": rec.get("d"),
        "status": facts.get("status") or rec.get("status"),
        "guest": facts.get("guest"),
        "first_blocker": facts.get("first_blocker"),
        "bolt11_no_browser": facts.get("bolt11_no_browser"),
        "co": facts.get("co"),
        "robots_disallow": robots,
        "login_wall": login,
        "unreachable": facts.get("status") == "error" and not robots and not login,
        "urls": urls,
        "record": rec,
    }


def _merge_checkout(observed: dict, domain: str, out_dir: str) -> dict:
    import checkout_probe
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        try:
            probed = checkout_probe.probe(browser, domain, {}, out_dir)
        finally:
            browser.close()
    if not isinstance(probed, dict):
        return observed
    note = probed.get("n") or ""
    if isinstance(note, str) and note.strip():
        observed["checkout_note"] = note
    if isinstance(note, str) and "robots" in note.lower():
        observed["robots_disallow"] = True
    if isinstance(note, str) and "login" in note.lower():
        observed["login_wall"] = True
        observed["first_blocker"] = observed.get("first_blocker") or "login-wall"
    urls = list(observed.get("urls") or [])
    for hop in probed.get("path") or []:
        if isinstance(hop, list) and len(hop) > 1 and isinstance(hop[1], str) and hop[1].startswith("http"):
            urls.append(hop[1])
    observed["urls"] = urls
    return observed


class _Redactor:
    def __init__(self) -> None:
        self.secrets: list[str] = []

    def add(self, value: str | None) -> None:
        if value and len(value) >= 6 and value not in self.secrets:
            self.secrets.append(value)

    def __call__(self, text: str) -> str:
        out = text
        for secret in self.secrets:
            out = out.replace(secret, "[redacted]")
        return out


def _reject_raw_token(argv: list[str]) -> bool:
    for arg in argv:
        if arg == "--token" or arg.startswith("--token="):
            print("refusing raw token on the command line; use --token-file or KM_INGEST_TOKEN", file=sys.stderr)
            return True
    return False


def _read_token(token_file: str | None, redactor: _Redactor) -> str | None:
    if token_file:
        with open(token_file, "r", encoding="utf-8") as f:
            token = f.read().strip()
    else:
        token = (os.environ.get("KM_INGEST_TOKEN") or "").strip()
    if token:
        redactor.add(token)
    return token or None


def _strip_query_token(url: str) -> str:
    base, _, query = url.partition("?")
    if not query:
        return url
    kept = []
    for part in query.split("&"):
        name = part.split("=", 1)[0].lower()
        if name in {"token", "access_token", "auth"}:
            continue
        kept.append(part)
    return base if not kept else base + "?" + "&".join(kept)


def _read_feed(feed: str, token: str | None, redactor: _Redactor) -> str:
    if feed.startswith("https://") or feed.startswith("http://"):
        url = _strip_query_token(feed)
        req = urllib.request.Request(url, headers={"Accept": "application/x-ndjson"})
        if token:
            req.add_header("Authorization", "Bearer " + token)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = resp.read(MAX_FEED_BYTES + 1)
        except urllib.error.URLError as exc:
            raise SystemExit(redactor(f"feed fetch failed: {type(exc).__name__}")) from None
        if len(data) > MAX_FEED_BYTES:
            raise SystemExit("feed exceeds size cap")
        return data.decode("utf-8", "replace")
    with open(feed, "r", encoding="utf-8") as f:
        text = f.read(MAX_FEED_BYTES + 1)
    if len(text) > MAX_FEED_BYTES:
        raise SystemExit("feed exceeds size cap")
    return text


class LockBusy(Exception):
    """Another referee already holds --lock-file."""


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


def _json_line(payload: dict, redactor: _Redactor) -> None:
    print(redactor(json.dumps(payload, sort_keys=True, ensure_ascii=False)))


def main(argv: list[str] | None = None, *, probe: Probe | None = None) -> int:
    args_in = list(sys.argv[1:] if argv is None else argv)
    if _reject_raw_token(args_in):
        return 2
    parser = argparse.ArgumentParser(prog="swarm_referee.py")
    parser.add_argument("--feed", required=True)
    parser.add_argument("--token-file")
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--limit", type=int, default=30)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--trust-list-json")
    parser.add_argument("--lock-file", default=None, help="Exclusive flock path (default: <out-dir>/swarm-referee.lock). Never unlinked.")
    parser.add_argument("--json", action="store_true", help="One JSON object on stdout; HUMAN_REVIEW prose goes to stderr")
    try:
        args = parser.parse_args(args_in)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2
    redactor = _Redactor()
    lock_path = args.lock_file or os.path.join(args.out_dir, "swarm-referee.lock")
    try:
        lock_fd = acquire_lock(lock_path)
    except LockBusy:
        if args.json:
            _json_line({"ok": False, "error": "lock busy", "exit": 3, "mode": None, "items_processed": 0, "verdicts": {}, "human_review_required": False, "report_path": None, "records_path": None, "proposed_update_path": None}, redactor)
        else:
            print("error: lock busy", file=sys.stderr)
        return 3
    try:
        try:
            token = _read_token(args.token_file, redactor)
            text = _read_feed(args.feed, token, redactor)
            trust = _load_trust_list(args.trust_list_json) if args.trust_list_json else ("swarm-trusted", [])
        except SystemExit as exc:
            message = redactor(str(exc))
            print(message, file=sys.stderr)
            if args.json:
                _json_line({"ok": False, "error": message, "exit": 1}, redactor)
            return 1
        except Exception as exc:
            message = redactor(f"{type(exc).__name__}: feed or trust list could not be read")
            print(message, file=sys.stderr)
            if args.json:
                _json_line({"ok": False, "error": message, "exit": 1}, redactor)
            return 1
        probing = bool(args.probe)
        observer = probe if probe is not None else live_probe
        limit = args.limit if args.limit and args.limit > 0 else 30
        if limit > 200:
            limit = 200
        report = run_referee(
            parse_feed(text),
            observer if probing else None,
            args.out_dir,
            limit=limit,
            trust_list=trust,
            probing=probing,
            announce=not args.json,
            redactor=redactor,
        )
        drafted = bool(report.get("trust_list_drafted"))
        if args.json:
            verdicts: dict[str, int] = {}
            for row in report.get("items") or []:
                verdict = str(row.get("verdict") or "")
                verdicts[verdict] = verdicts.get(verdict, 0) + 1
            summary = {
                "ok": True,
                "mode": report.get("mode"),
                "items_processed": len(report.get("order") or []),
                "verdicts": verdicts,
                "human_review_required": drafted,
                "report_path": os.path.join(args.out_dir, "referee-report.json"),
                "records_path": os.path.join(args.out_dir, "records.jsonl") if probing else None,
                "proposed_update_path": os.path.join(args.out_dir, "proposed-trust-list-update.json") if drafted else None,
            }
            _json_line(summary, redactor)
            if drafted:
                print(HUMAN_REVIEW, file=sys.stderr)
        return 4 if drafted else 0
    finally:
        os.close(lock_fd)


if __name__ == "__main__":
    raise SystemExit(main())
