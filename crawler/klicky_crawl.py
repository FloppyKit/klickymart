#!/usr/bin/env python3
"""klicky-crawl: standalone CLI for federated KlickyMart store crawling & signing.

Subcommands:
  keygen      Generate an operator Nostr keypair (writes 0600 nsec file; prints npub/hex only)
  crawl       Crawl store domains honestly (robots.txt + gate + egress guard; no stealth)
  sign        Sign redacted store records as canonical L=klickymart kind-31420 Nostr events
  verify      Verify signed kind-31420 NDJSON events (BIP-340 signature + tag/content parity)
  publish     Publish verified Nostr events to relays (dry-run by default; requires --publish)
  list-event  Build & sign a NIP-51 kind-30000 follow-set of trusted crawler pubkeys
  request-freshness  Sign a kind-30425 scout-need (dry-run unless --publish)
  scout       Honest freshness scout (kind 31420 + kind 1426; dry-run unless --publish)

Key safety: secrets are loaded by file path only (--key-file or $KM_CRAWLER_NSEC),
never accepted as a raw secret argument, and never printed or logged.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import bip340  # noqa: E402
from kinds import KIND_SITE, LEGACY_NS, NS  # noqa: E402
import klicky_scout  # noqa: E402
from nostr_tags import tags_for, tags_match_content, validate_domain  # noqa: E402
import publish_relay  # noqa: E402
from url_redact import redact  # noqa: E402

KIND_FOLLOW_SET = 30000
DEFAULT_KEY_FILE = os.path.expanduser("~/.config/klickymart/crawler.nsec")
_HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_PRODUCT_RE = re.compile(r"^[A-Za-z][A-Za-z0-9._-]{1,47}(?:/[0-9]+(?:\.[0-9]+){0,2})?$")
_D_TAG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_FORBIDDEN_UA_TOKENS = (
    "mozilla",
    "chrome",
    "chromium",
    "safari",
    "firefox",
    "gecko",
    "applewebkit",
    "edg",
    "opr",
)
_PUBLISHABLE_KINDS = set(publish_relay.PUBLISH_KINDS) | {KIND_FOLLOW_SET}


def resolve_key_path(cli_path: str | None) -> str:
    """Resolve secret key file path; refuse raw nsec/hex passed on the command line."""
    raw = cli_path if cli_path is not None else os.environ.get("KM_CRAWLER_NSEC", DEFAULT_KEY_FILE)
    if not raw or not raw.strip():
        raise ValueError("key file path is empty")
    val = raw.strip()
    if val.lower().startswith("nsec1") or _HEX64_RE.fullmatch(val):
        raise ValueError("--key-file expects a file path, never a raw secret key or nsec")
    return os.path.expanduser(val)


def read_secret_from_path(path: str) -> bytes:
    with open(path, "r", encoding="utf-8") as f:
        raw = f.read().strip()
    return bip340.parse_secret_bytes(raw)


def build_operator_ua(agent_name: str, contact: str | None = None) -> tuple[str, str]:
    """Validate and construct an honest crawler User-Agent string and robots token.

    Rejects browser-spoofing tokens so federated crawlers remain transparent to sites.
    """
    name = (agent_name or "").strip()
    if not _PRODUCT_RE.fullmatch(name):
        raise ValueError("invalid --agent-name (expected e.g. MyShopBot/0.1)")
    base_token = name.split("/", 1)[0]
    low = base_token.lower()
    if any(tok in low for tok in _FORBIDDEN_UA_TOKENS):
        raise ValueError(f"browser-spoofing --agent-name is forbidden: {base_token!r}")
    product = name if "/" in name else f"{name}/0.1"
    if contact:
        c = contact.strip()
        if any(ord(ch) < 33 or ord(ch) > 126 or ch in "();" for ch in c):
            raise ValueError("invalid --contact value")
        if not (c.startswith("https://") or c.startswith("http://") or c.startswith("mailto:") or "@" in c):
            raise ValueError("--contact must be an https:// URL or email address")
        ua = f"{product} Agent/{base_token} (+{c})"
    else:
        ua = f"{product} Agent/{base_token}"
    return ua, base_token


def _atomic_write_text(path: str, text: str, mode: int | None = None) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".km-tmp-", dir=parent)
    try:
        if mode is not None:
            os.fchmod(fd, mode)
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


def cmd_keygen(args: argparse.Namespace) -> int:
    key_path = resolve_key_path(args.key_file)
    if os.path.exists(key_path) and not args.force:
        print(f"error: key file already exists: {key_path} (pass --force to overwrite)", file=sys.stderr)
        return 1
    parent = os.path.dirname(os.path.abspath(key_path))
    os.makedirs(parent, mode=0o700, exist_ok=True)

    seckey = bip340.generate_secret_bytes()
    pubkey = bip340.xonly_pubkey(seckey)
    nsec = bip340.encode_nsec(seckey)
    npub = bip340.encode_npub(pubkey)
    pub_hex = pubkey.hex()

    if args.force:
        _atomic_write_text(key_path, nsec + "\n", mode=0o600)
    else:
        fd = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(nsec + "\n")
            f.flush()
            os.fsync(f.fileno())

    npub_path = str(Path(key_path).with_suffix(".npub"))
    _atomic_write_text(npub_path, npub + "\n", mode=0o644)
    # Never print nsec
    nsec = ""
    seckey = b""
    out = {"npub": npub, "pubkey": pub_hex, "key_file": key_path, "npub_file": npub_path}
    print(json.dumps(out))
    return 0


def cmd_sign(args: argparse.Namespace) -> int:
    key_path = resolve_key_path(args.key_file)
    if not os.path.isfile(key_path):
        print(f"error: key file not found: {key_path}", file=sys.stderr)
        return 1
    if not os.path.isfile(args.records):
        print(f"error: records file not found: {args.records}", file=sys.stderr)
        return 1

    seckey = read_secret_from_path(key_path)
    pub_hex = bip340.xonly_pubkey(seckey).hex()
    npub = bip340.encode_npub(bytes.fromhex(pub_hex))
    created_at = int(args.created_at) if args.created_at is not None else None

    lines_out: list[str] = []
    signed = 0
    skipped = 0
    try:
        with open(args.records, "r", encoding="utf-8") as f:
            for lineno, raw_line in enumerate(f, 1):
                line = raw_line.strip()
                if not line:
                    continue
                rec = redact(json.loads(line))
                try:
                    tags = tags_for(rec)
                except ValueError as e:
                    print(f"skip line {lineno}: {e}", file=sys.stderr)
                    skipped += 1
                    continue
                content = json.dumps(rec, ensure_ascii=False, separators=(",", ":"))
                ev_ts = created_at if created_at is not None else int(rec.get("ts") or time.time())
                ev = bip340.sign_nostr_event(seckey, KIND_SITE, tags, content, created_at=ev_ts)
                ok, reason = bip340.verify_nostr_event(ev, KIND_SITE)
                if not ok or not tags_match_content(ev["tags"], rec):
                    print(f"error: self-verify failed on line {lineno}: {reason}", file=sys.stderr)
                    return 1
                lines_out.append(json.dumps(ev, ensure_ascii=False, separators=(",", ":")))
                signed += 1
    finally:
        seckey = b""

    _atomic_write_text(args.out, ("\n".join(lines_out) + ("\n" if lines_out else "")))
    print(json.dumps({"signed": signed, "skipped": skipped, "author": npub, "pubkey": pub_hex, "out": args.out}))
    return 0 if (signed > 0 or args.allow_empty) else 1


def _event_namespace(tags: list[list[str]]) -> str | None:
    for t in tags:
        if len(t) >= 2 and t[0] == "L":
            return t[1]
    return None


def verify_events_file(
    path: str,
    expected_pubkey: str | None = None,
    allow_legacy: bool = False,
    allow_empty: bool = False,
) -> tuple[bool, dict[str, Any]]:
    want_pk = bip340.parse_pubkey_hex(expected_pubkey) if expected_pubkey else None
    total = 0
    valid = 0
    errors: list[str] = []

    with open(path, "r", encoding="utf-8") as f:
        for lineno, raw_line in enumerate(f, 1):
            line = raw_line.strip()
            if not line:
                continue
            total += 1
            try:
                ev = json.loads(line)
            except json.JSONDecodeError as e:
                errors.append(f"line {lineno}: bad_json ({e})")
                continue
            ok, reason = bip340.verify_nostr_event(ev, KIND_SITE)
            if not ok:
                errors.append(f"line {lineno}: {reason}")
                continue
            if want_pk and ev["pubkey"] != want_pk:
                errors.append(f"line {lineno}: pubkey_mismatch ({ev["pubkey"]})")
                continue
            ns = _event_namespace(ev["tags"])
            if ns != NS and not (allow_legacy and ns in LEGACY_NS):
                errors.append(f"line {lineno}: bad_namespace ({ns!r})")
                continue
            try:
                rec = json.loads(ev["content"])
            except json.JSONDecodeError:
                errors.append(f"line {lineno}: content_not_json")
                continue
            if not isinstance(rec, dict):
                errors.append(f"line {lineno}: content_not_object")
                continue
            if ns == NS:
                try:
                    if not tags_match_content(ev["tags"], rec):
                        errors.append(f"line {lineno}: tags_mismatch_content")
                        continue
                except ValueError as e:
                    errors.append(f"line {lineno}: invalid_record ({e})")
                    continue
            valid += 1

    ok_all = (len(errors) == 0) and (total > 0 or allow_empty)
    if total == 0 and not allow_empty:
        errors.append("no events found")
    return ok_all, {"total": total, "valid": valid, "errors": errors[:20], "error_count": len(errors)}


def cmd_verify(args: argparse.Namespace) -> int:
    if not os.path.isfile(args.events):
        print(f"error: events file not found: {args.events}", file=sys.stderr)
        return 1
    ok, summary = verify_events_file(
        args.events,
        expected_pubkey=args.pubkey,
        allow_legacy=args.allow_legacy,
        allow_empty=args.allow_empty,
    )
    print(json.dumps(summary))
    return 0 if ok else 1


def cmd_list_event(args: argparse.Namespace) -> int:
    key_path = resolve_key_path(args.key_file)
    if not os.path.isfile(key_path):
        print(f"error: key file not found: {key_path}", file=sys.stderr)
        return 1
    d_tag = (args.d or "").strip().lower()
    if not _D_TAG_RE.fullmatch(d_tag):
        print(f"error: invalid --d tag: {d_tag!r}", file=sys.stderr)
        return 1

    raw_tokens: list[str] = []
    if args.pubkeys:
        raw_tokens.extend(re.split(r"[\s,]+", args.pubkeys.strip()))
    if args.pubkeys_file:
        with open(args.pubkeys_file, "r", encoding="utf-8") as f:
            for line in f:
                body = line.split("#", 1)[0].strip()
                if body:
                    raw_tokens.extend(re.split(r"[\s,]+", body))

    crawlers: list[str] = []
    for tok in raw_tokens:
        tok = tok.strip()
        if not tok:
            continue
        pk = bip340.parse_pubkey_hex(tok)
        if pk not in crawlers:
            crawlers.append(pk)
    if not crawlers:
        print("error: at least one trusted crawler pubkey is required", file=sys.stderr)
        return 1
    if len(crawlers) > 500:
        print("error: too many crawler pubkeys (max 500)", file=sys.stderr)
        return 1

    tags: list[list[str]] = [["d", d_tag], ["L", NS]]
    if args.title:
        tags.append(["title", args.title.strip()[:120]])
    for pk in crawlers:
        tags.append(["p", pk])

    seckey = read_secret_from_path(key_path)
    try:
        ev = bip340.sign_nostr_event(
            seckey,
            KIND_FOLLOW_SET,
            tags,
            "",
            created_at=int(args.created_at) if args.created_at is not None else None,
        )
    finally:
        seckey = b""

    ok, reason = bip340.verify_nostr_event(ev, KIND_FOLLOW_SET)
    if not ok:
        print(f"error: self-verify failed: {reason}", file=sys.stderr)
        return 1

    coord = f"{KIND_FOLLOW_SET}:{ev["pubkey"]}:{d_tag}"
    _atomic_write_text(args.out, json.dumps(ev, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(json.dumps({"coordinate": coord, "crawlers": len(crawlers), "id": ev["id"], "out": args.out}))
    return 0


def cmd_publish(args: argparse.Namespace) -> int:
    if args.dry_run and args.publish:
        print("error: --dry-run and --publish cannot be combined", file=sys.stderr)
        return 2
    if not os.path.isfile(args.events):
        print(f"error: events file not found: {args.events}", file=sys.stderr)
        return 1

    relays = [publish_relay.validate_relay_url(r) for r in (args.relay or [])]
    if args.publish and not relays:
        print("error: --publish requires at least one --relay URL", file=sys.stderr)
        return 2

    events: list[dict[str, Any]] = []
    with open(args.events, "r", encoding="utf-8") as f:
        for lineno, raw_line in enumerate(f, 1):
            line = raw_line.strip()
            if not line:
                continue
            ev = json.loads(line)
            ok, reason = bip340.verify_nostr_event(ev)
            if not ok:
                print(f"error: invalid event on line {lineno}: {reason}", file=sys.stderr)
                return 1
            if ev["kind"] not in _PUBLISHABLE_KINDS:
                print(f"error: unsupported kind on line {lineno}: {ev["kind"]}", file=sys.stderr)
                return 1
            events.append(ev)
            if args.limit is not None and len(events) >= args.limit:
                break

    if not events:
        print("error: no events to publish", file=sys.stderr)
        return 1

    if not args.publish:
        print(json.dumps({
            "mode": "dry-run",
            "events": len(events),
            "relays": relays,
            "note": "No sockets opened. Pass --publish and --relay to send live.",
        }))
        return 0

    published = 0
    failed = 0
    for r in relays:
        for ev in events:
            if publish_relay._ws_publish(r, ev, timeout=args.timeout):
                published += 1
            else:
                failed += 1
    print(json.dumps({"mode": "publish", "events": len(events), "relays": relays, "ok": published, "failed": failed}))
    return 0 if failed == 0 else 1


def cmd_crawl(args: argparse.Namespace) -> int:
    if args.agent_name:
        ua_str, ua_token = build_operator_ua(args.agent_name, args.contact)
    else:
        ua_str = None
        ua_token = None

    sites_path = args.sites
    tmp_sites: str | None = None
    if args.domains:
        domains = [validate_domain(d.strip().lower()) for d in args.domains.split(",") if d.strip()]
        if not domains:
            print("error: --domains is empty", file=sys.stderr)
            return 2
        entries = [{"d": d, "url": f"https://{d}/"} for d in domains]
        fd, tmp_sites = tempfile.mkstemp(prefix="km-sites-", suffix=".json")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(entries, f)
        sites_path = tmp_sites
    elif not sites_path or not os.path.isfile(sites_path):
        print("error: provide a sites.json path or --domains d1,d2", file=sys.stderr)
        return 2

    try:
        import crawl as crawl_mod  # noqa: E402
        import ua as ua_mod  # noqa: E402

        if ua_str and ua_token:
            ua_mod.UA = ua_str
            ua_mod.UA_TOKEN = ua_token
            crawl_mod.UA = ua_str
            crawl_mod.UA_TOKEN = ua_token

        argv = [
            "crawl.py",
            sites_path,
            "--out", args.out,
            "--batch", str(args.batch),
            "--offset", str(args.offset),
        ]
        if args.force:
            argv.append("--force")
        if args.only:
            argv.extend(["--only", args.only])
        if args.tos:
            argv.extend(["--tos", args.tos])
        if args.require_tos:
            argv.append("--require-tos")

        old_argv = sys.argv
        try:
            sys.argv = argv
            crawl_mod.main()
        finally:
            sys.argv = old_argv

        # Optional operator vantage stamp
        if args.vantage:
            outp = os.path.join(args.out, "records.jsonl")
            if os.path.isfile(outp):
                stamped: list[str] = []
                with open(outp, "r", encoding="utf-8") as f:
                    for line in f:
                        if not line.strip():
                            continue
                        rec = json.loads(line)
                        rec["vantage"] = {"ip": args.vantage.strip()[:64]}
                        stamped.append(json.dumps(redact(rec), ensure_ascii=False, separators=(",", ":")))
                _atomic_write_text(outp, "\n".join(stamped) + ("\n" if stamped else ""))
        return 0
    finally:
        if tmp_sites and os.path.exists(tmp_sites):
            try:
                os.unlink(tmp_sites)
            except OSError:
                pass


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="klicky-crawl", description="Federated KlickyMart store crawler & signer CLI")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_kg = sub.add_parser("keygen", help="Generate an operator Nostr keypair (0600 nsec file; prints npub only)")
    p_kg.add_argument("--key-file", default=None, help="Output path for nsec file (default $KM_CRAWLER_NSEC or ~/.config/klickymart/crawler.nsec)")
    p_kg.add_argument("--force", action="store_true", help="Overwrite existing key file")
    p_kg.set_defaults(func=cmd_keygen)

    p_cr = sub.add_parser("crawl", help="Crawl stores honestly (robots.txt honored, no stealth)")
    p_cr.add_argument("sites", nargs="?", default=None, help="Path to sites.json")
    p_cr.add_argument("--domains", default=None, help="Comma-separated canonical domains (alternative to sites.json)")
    p_cr.add_argument("--out", default="out", help="Output directory (default: out)")
    p_cr.add_argument("--agent-name", default=None, help="Honest operator product token, e.g. MyShopBot/0.1 (no browser spoofing)")
    p_cr.add_argument("--contact", default=None, help="Operator bot info URL or email for User-Agent")
    p_cr.add_argument("--vantage", default=None, help="Operator vantage label (e.g. residential-us, vps-eu)")
    p_cr.add_argument("--batch", type=int, default=25)
    p_cr.add_argument("--offset", type=int, default=0)
    p_cr.add_argument("--force", action="store_true")
    p_cr.add_argument("--only", default="")
    p_cr.add_argument("--tos", default=None)
    p_cr.add_argument("--require-tos", action="store_true")
    p_cr.set_defaults(func=cmd_crawl)

    p_sg = sub.add_parser("sign", help="Sign redacted records NDJSON as kind-31420 events (L=klickymart)")
    p_sg.add_argument("records", help="Input records.ndjson / records.jsonl")
    p_sg.add_argument("--out", required=True, help="Output signed events.ndjson path")
    p_sg.add_argument("--key-file", default=None, help="Path to operator nsec file (never pass raw key)")
    p_sg.add_argument("--created-at", type=int, default=None, help="Optional fixed Unix timestamp")
    p_sg.add_argument("--allow-empty", action="store_true")
    p_sg.set_defaults(func=cmd_sign)

    p_vf = sub.add_parser("verify", help="Verify signed kind-31420 NDJSON events")
    p_vf.add_argument("events", help="Input events.ndjson")
    p_vf.add_argument("--pubkey", default=None, help="Require specific author pubkey (64-hex or npub1...)")
    p_vf.add_argument("--allow-legacy", action="store_true", help="Accept legacy L=nip-xx namespace")
    p_vf.add_argument("--allow-empty", action="store_true")
    p_vf.set_defaults(func=cmd_verify)

    p_ls = sub.add_parser("list-event", help="Sign a NIP-51 kind-30000 follow-set of trusted crawler pubkeys")
    p_ls.add_argument("--pubkeys", default="", help="Comma/space-separated crawler pubkeys (hex or npub1...)")
    p_ls.add_argument("--pubkeys-file", default=None, help="Optional file with one pubkey per line")
    p_ls.add_argument("--d", default="klickymart-crawlers", help="NIP-51 list d-tag (default: klickymart-crawlers)")
    p_ls.add_argument("--title", default="KlickyMart Trusted Crawlers", help="Human-readable list title")
    p_ls.add_argument("--key-file", default=None, help="Path to curator nsec file (never pass raw key)")
    p_ls.add_argument("--created-at", type=int, default=None)
    p_ls.add_argument("--out", required=True, help="Output signed event JSON path")
    p_ls.set_defaults(func=cmd_list_event)

    p_pb = sub.add_parser("publish", help="Publish verified events to relays (dry-run by default)")
    p_pb.add_argument("events", help="Input signed events.ndjson or single event JSON")
    p_pb.add_argument("--relay", action="append", default=[], help="Relay wss:// URL (repeatable; ws:// loopback only)")
    p_pb.add_argument("--publish", action="store_true", help="Actually send events to relays")
    p_pb.add_argument("--dry-run", action="store_true", help="Verify only without opening sockets (default)")
    p_pb.add_argument("--limit", type=int, default=None, help="Max events to read/publish")
    p_pb.add_argument("--timeout", type=float, default=20.0, help="Per-event relay timeout seconds")
    p_pb.set_defaults(func=cmd_publish)

    p_rf = sub.add_parser("request-freshness", help="Sign a kind-30425 scout-need (dry-run unless --publish)")
    p_rf.add_argument("--domain", required=True, help="Canonical registrable domain")
    p_rf.add_argument("--scope", default="checkout", help="basic, checkout, 402, or offers (default checkout)")
    p_rf.add_argument("--reward", default=None, help="Informational reward text, at most 80 characters (zero ranking weight)")
    p_rf.add_argument("--max-age-s", type=int, default=None, help="Optional positive max age in seconds")
    p_rf.add_argument("--out", default=None, help="Write the signed event JSON here")
    p_rf.add_argument("--relay", action="append", default=[], help="Relay URL (repeatable; wss://, or ws:// on loopback)")
    p_rf.add_argument("--publish", action="store_true", help="Send the event to --relay (default is local only)")
    p_rf.add_argument("--key-file", default=None, help="Path to nsec file (never a raw key)")
    p_rf.add_argument("--created-at", type=int, default=None, help="Optional fixed Unix timestamp")
    p_rf.add_argument("--timeout", type=float, default=15.0, help="Relay timeout seconds")
    p_rf.add_argument("--json", action="store_true", help="Emit one JSON object on stdout; diagnostics go to stderr")
    p_rf.set_defaults(func=klicky_scout.cmd_request_freshness)

    p_sc = sub.add_parser("scout", help="Honest scout: answer 30425 needs and/or refresh a domain list")
    p_sc.add_argument("--once", action="store_true", help="Run a single cycle and exit")
    p_sc.add_argument("--interval-s", type=int, default=None, help="Loop forever, sleeping at least 30 seconds between cycles")
    p_sc.add_argument("--watch-needs", action="store_true", help="Poll --relay for verified kind-30425 scout-needs")
    p_sc.add_argument("--allow-requesters", default=None, help="Pubkey file or csv; only these requesters can trigger a crawl")
    p_sc.add_argument("--domains-file", default=None, help="Newline-separated maintenance domains")
    p_sc.add_argument("--domains", default=None, help="Comma-separated maintenance domains")
    p_sc.add_argument("--work-feed", default=None, help="Optional local NDJSON file or https:// URL for conflict/slack domains")
    p_sc.add_argument("--token-file", default=None, help="Optional bearer token file path for --work-feed (never pass raw token)")
    p_sc.add_argument("--freshness-days", type=int, default=30, help="Skip maintenance domains observed more recently than this (default 30)")
    p_sc.add_argument("--agent-name", required=True, help="Honest product token, e.g. MyScout/0.1")
    p_sc.add_argument("--contact", required=True, help="https:// URL or email for the User-Agent")
    p_sc.add_argument("--key-file", default=None, help="Path to nsec file (never a raw key)")
    p_sc.add_argument("--relay", action="append", default=[], help="Relay URL (repeatable)")
    p_sc.add_argument("--publish", action="store_true", help="Publish signed events (default writes --out-dir only)")
    p_sc.add_argument("--domain-cooldown-s", type=int, default=3600, help="Minimum seconds between probes of one domain (default 3600, minimum 60)")
    p_sc.add_argument("--egress-backoff-s", type=int, default=86400, help="Backoff seconds after an egress skip (default 86400, range 3600..604800)")
    p_sc.add_argument("--max-domains-per-cycle", type=int, default=20, help="Probe budget per cycle (default 20, maximum 100)")
    p_sc.add_argument("--out-dir", required=True, help="Directory for signed events and evidence")
    p_sc.add_argument("--state", default=None, help="Cooldown/cursor JSON (default: <out-dir>/scout-state.json)")
    p_sc.add_argument("--timeout", type=float, default=15.0, help="Relay timeout seconds")
    p_sc.add_argument("--created-at", type=int, default=None, help="Optional fixed Unix timestamp for signed events")
    p_sc.add_argument("--lock-file", default=None, help="Exclusive flock path (default: <state>.lock). Never unlinked. Exit 3 if held.")
    p_sc.add_argument("--json", action="store_true", help="Emit one JSON object on stdout; diagnostics go to stderr")
    p_sc.set_defaults(func=klicky_scout.cmd_scout)

    return ap


def _cli_error(args: argparse.Namespace | None, code: int, message: str) -> int:
    print(f"error: {message}", file=sys.stderr)
    if args is not None and getattr(args, "json", False):
        print(json.dumps({"ok": False, "error": message, "exit": code}, ensure_ascii=False))
    return code


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    for tok in raw_argv:
        if tok == "--token" or tok.startswith("--token="):
            msg = "refusing raw --token on the command line; use --token-file"
            print(f"error: {msg}", file=sys.stderr)
            if "--json" in raw_argv:
                print(json.dumps({"ok": False, "error": msg, "exit": 2}, ensure_ascii=False))
            return 2
    ap = build_parser()
    try:
        args = ap.parse_args(raw_argv)
    except SystemExit as exc:
        code = exc.code
        if code in (0, None):
            return 0
        return code if isinstance(code, int) else 2
    try:
        return int(args.func(args))
    except klicky_scout.LockBusy as e:
        return _cli_error(args, 3, str(e) or "lock busy")
    except ValueError as e:
        return _cli_error(args, 2, str(e))
    except Exception as e:
        return _cli_error(args, 1, f"{type(e).__name__}: {e}")


if __name__ == "__main__":
    sys.exit(main())
