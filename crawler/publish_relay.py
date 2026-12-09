#!/usr/bin/env python3
"""Re-sign data/records.ndjson under L=klickymart, or publish already-signed events.

Default is dry-run: no sockets, no key read, no relay writes. Live signing and
publishing run only when --publish is passed together with one or more --relay
URLs. The key is read by path from $KM_CRAWLER_NSEC (default
/home/box/secrets/klickymart/crawler.nsec) and only then. It is never printed,
logged, or accepted as a CLI argument.

nostr_sdk and websockets are imported inside the live path only, so --dry-run
and unit tests need nothing beyond the stdlib plus nostr_tags / url_redact.
"""
import argparse
import hashlib
import json
import os
import sys
from urllib.parse import urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, HERE)

from kinds import KIND_SITE, NS  # noqa: E402
from nostr_tags import tags_for, tags_match_content  # noqa: E402
from url_redact import redact  # noqa: E402

DEFAULT_NSEC = "/home/box/secrets/klickymart/crawler.nsec"
DEFAULT_RECORDS = os.path.join(REPO, "data", "records.ndjson")
# Kinds a mirror is expected to carry. Pre-signed input must be one of these.
PUBLISH_KINDS = {31420, 30420, 30421, 30423, 420, 421, 422, 1420, 1423}
LOCAL_WS_HOSTS = {"localhost", "127.0.0.1"}


class RelayURLError(ValueError):
    pass


def validate_relay_url(url: str) -> str:
    """Allow wss://, and ws:// only for localhost / 127.0.0.1. Reject userinfo and controls."""
    if not isinstance(url, str) or not url or any(ord(c) < 33 or ord(c) > 126 for c in url):
        raise RelayURLError("relay URL must be printable ASCII with no spaces or control characters")
    if "@" in url:
        raise RelayURLError("relay URL must not contain credentials")
    try:
        parts = urlsplit(url)
    except ValueError as e:
        raise RelayURLError("relay URL is not a URL") from e
    if parts.username or parts.password:
        raise RelayURLError("relay URL must not contain credentials")
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if not host or host != parts.hostname.lower():
        raise RelayURLError("relay URL has no host")
    if scheme == "wss":
        pass
    elif scheme == "ws":
        if host not in LOCAL_WS_HOSTS:
            raise RelayURLError("ws:// is only allowed for localhost or 127.0.0.1")
    else:
        raise RelayURLError("relay URL scheme must be wss (or ws on localhost)")
    if parts.query or parts.fragment:
        raise RelayURLError("relay URL must not have a query or fragment")
    return url


def l_values(tags) -> list:
    out = []
    for t in tags or []:
        if isinstance(t, (list, tuple)) and t and t[0] == "L" and len(t) >= 2:
            out.append(t[1])
    return out


def assert_namespace(tags) -> None:
    vals = l_values(tags)
    if vals != [NS]:
        raise ValueError("event is not under L=klickymart")


def canonical_event_id(ev: dict) -> str:
    body = [0, str(ev["pubkey"]).lower(), int(ev["created_at"]), int(ev["kind"]), ev["tags"], ev["content"]]
    raw = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def event_integrity(ev: dict) -> None:
    """Id matches the NIP-01 serialization. Signature bytes are checked for shape here; nostr_sdk verifies them live."""
    if not isinstance(ev, dict):
        raise ValueError("event is not an object")
    for k in ("id", "pubkey", "sig", "kind", "created_at", "tags", "content"):
        if k not in ev:
            raise ValueError("event missing " + k)
    if not isinstance(ev["content"], str) or not isinstance(ev["tags"], list):
        raise ValueError("event tags/content have the wrong shape")
    eid = str(ev["id"]).lower()
    if len(eid) != 64 or any(c not in "0123456789abcdef" for c in eid):
        raise ValueError("event id is not 64 hex")
    if canonical_event_id(ev) != eid:
        raise ValueError("event id does not match content")
    sig = str(ev["sig"]).lower()
    if len(sig) != 128 or any(c not in "0123456789abcdef" for c in sig):
        raise ValueError("event sig is not 128 hex")
    if int(ev["kind"]) not in PUBLISH_KINDS:
        raise ValueError("event kind is not in the mirror set")
    assert_namespace(ev["tags"])


def record_content(record: dict) -> str:
    return json.dumps(record, separators=(",", ":"), sort_keys=True, ensure_ascii=False)


def plan_record(record: dict) -> dict:
    """Redact, build canonical tags, and refuse anything that is not L=klickymart."""
    clean = redact(record)
    tags = tags_for(clean)
    if not tags_match_content(tags, clean):
        raise ValueError("tags do not match redacted content")
    assert_namespace(tags)
    if "ts" not in clean:
        raise ValueError("record has no ts")
    return {
        "d": clean.get("d"),
        "kind": KIND_SITE,
        "created_at": int(clean["ts"]),
        "tags": tags,
        "content": record_content(clean),
        "record": clean,
    }


def load_state(path: str | None) -> dict:
    if not path or not os.path.exists(path):
        return {"v": 1, "done": []}
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or not isinstance(data.get("done"), list):
        raise ValueError("state file is not a checkpoint")
    data.setdefault("v", 1)
    return data


def save_state(path: str | None, state: dict) -> None:
    if not path:
        return
    path = os.path.abspath(path)
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = path + ".tmp"
    payload = json.dumps(state, sort_keys=True, separators=(",", ":")).encode("utf-8") + b"\n"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, payload)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def read_key_material() -> str:
    """Read the nsec file. Caller must not log the return value."""
    path = os.environ.get("KM_CRAWLER_NSEC", DEFAULT_NSEC)
    with open(path, "r", encoding="utf-8") as f:
        return f.read().strip()


def sign_plans(plans: list) -> list:
    """Sign with nostr_sdk. Imported only on the live path."""
    from nostr_sdk import EventBuilder, Keys, Kind, Tag, Timestamp

    secret = read_key_material()
    try:
        keys = Keys.parse(secret)
    finally:
        secret = ""
    signed = []
    for plan in plans:
        ev = EventBuilder(Kind(plan["kind"]), plan["content"]).tags(
            [Tag.parse(list(x)) for x in plan["tags"]]
        ).custom_created_at(Timestamp.from_secs(int(plan["created_at"]))).finalize_unsigned(keys.public_key()).sign(keys)
        obj = json.loads(ev.as_json())
        event_integrity(obj)
        signed.append(obj)
    return signed


def publish_live(relays: list, events: list) -> int:
    """Open sockets and write EVENT frames. Not called in dry-run."""
    import asyncio
    import websockets

    async def one(url: str, ev: dict) -> bool:
        async with websockets.connect(url, open_timeout=20, close_timeout=5, max_size=2 ** 20) as ws:
            await ws.send(json.dumps(["EVENT", ev]))
            while True:
                raw = await asyncio.wait_for(ws.recv(), 20)
                msg = json.loads(raw)
                if isinstance(msg, list) and msg and msg[0] == "OK" and str(msg[1]).lower() == str(ev["id"]).lower():
                    return bool(msg[2])
                if isinstance(msg, list) and msg and msg[0] == "NOTICE":
                    return False

    async def all_events() -> int:
        n = 0
        for ev in events:
            oks = await asyncio.gather(*[one(url, ev) for url in relays], return_exceptions=True)
            if not any(x is True for x in oks):
                raise RuntimeError("relay did not accept an event")
            n += 1
        return n

    return asyncio.run(all_events())


def _append_out(path: str | None, rows: list, truncate: bool) -> None:
    if not path:
        return
    mode = "w" if truncate else "a"
    with open(path, mode, encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, separators=(",", ":"), sort_keys=True) + "\n")


def _iter_jsonl(path: str):
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            if line.strip():
                yield json.loads(line)


def run_records(path: str, state: dict, limit: int | None, done_key: str = "done") -> tuple:
    done = set(state.get(done_key) or [])
    planned, skipped, rejected = [], 0, []
    fresh = not done
    for rec in _iter_jsonl(path):
        d = rec.get("d")
        key = str(d) if d else ""
        if key and key in done:
            skipped += 1
            continue
        if limit is not None and len(planned) >= limit:
            break
        try:
            planned.append(plan_record(rec))
        except (ValueError, TypeError) as e:
            rejected.append(key or "?" + ": " + str(e).splitlines()[0][:160])
    return planned, skipped, rejected, fresh


def run_events(path: str, state: dict, limit: int | None, done_key: str = "done") -> tuple:
    done = set(state.get(done_key) or [])
    planned, skipped, rejected = [], 0, []
    fresh = not done
    for ev in _iter_jsonl(path):
        eid = str(ev.get("id") or "")
        if eid and eid in done:
            skipped += 1
            continue
        if limit is not None and len(planned) >= limit:
            break
        try:
            event_integrity(ev)
        except (ValueError, TypeError, KeyError) as e:
            rejected.append((eid[:12] or "?") + ": " + str(e).splitlines()[0][:160])
            continue
        planned.append(ev)
    return planned, skipped, rejected, fresh


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Dry-run (default) or publish KlickyMart events. Never pass a key on the CLI.")
    ap.add_argument("--records", default=None, help="records NDJSON (default: data/records.ndjson when --events is omitted)")
    ap.add_argument("--events", default=None, help="pre-signed events NDJSON; verified for L=klickymart and id integrity")
    ap.add_argument("--state", default=None, help="atomic resumable checkpoint JSON")
    ap.add_argument("--out-events", default=None, help="write signed events (or dry-run audit rows) here")
    ap.add_argument("--relay", action="append", default=[], help="repeatable relay URL; required with --publish")
    ap.add_argument("--publish", action="store_true", help="sign (if needed) and publish; requires --relay")
    ap.add_argument("--dry-run", action="store_true", help="explicit no-network mode (this is already the default)")
    ap.add_argument("--limit", type=int, default=None, help="max new rows this run (resume continues the rest)")
    args = ap.parse_args(argv)
    if args.limit is not None and args.limit < 0:
        print("refusing: --limit must be >= 0", file=sys.stderr)
        return 2
    if args.records and args.events:
        print("refusing: pass only one of --records or --events", file=sys.stderr)
        return 2

    relays = []
    try:
        relays = [validate_relay_url(u) for u in args.relay]
    except RelayURLError as e:
        print("refusing: " + str(e), file=sys.stderr)
        return 2
    if args.publish and not relays:
        print("refusing: --publish requires at least one --relay", file=sys.stderr)
        return 2
    # --dry-run is the default. --publish is the only switch that may open a socket, and only with relays.
    live = bool(args.publish and relays)

    try:
        state = load_state(args.state)
    except (OSError, ValueError) as e:
        print("refusing: bad state file", file=sys.stderr)
        return 2

    # Dry-run progress and live publishes are separate lists so a rehearsal cannot skip the real sign.
    done_key = "published" if live else "done"
    state.setdefault(done_key, [])
    if args.events:
        src = args.events
        mode = "events"
        planned, skipped, rejected, fresh = run_events(src, state, args.limit, done_key)
    else:
        src = args.records or DEFAULT_RECORDS
        mode = "records"
        try:
            planned, skipped, rejected, fresh = run_records(src, state, args.limit, done_key)
        except OSError:
            print("refusing: records unreadable", file=sys.stderr)
            return 2

    for why in rejected:
        print("reject " + why, file=sys.stderr)

    out_rows = []
    if live and mode == "records":
        try:
            signed = sign_plans(planned)
        except OSError:
            print("refusing: crawler key unreadable", file=sys.stderr)
            return 2
        except Exception:
            print("refusing: signing failed", file=sys.stderr)
            return 2
        try:
            publish_live(relays, signed)
        except Exception:
            print("refusing: publish failed", file=sys.stderr)
            return 1
        out_rows = signed
        for ev in signed:
            dtag = next((t[1] for t in ev.get("tags") or [] if t and t[0] == "d"), None)
            if dtag and dtag not in state[done_key]:
                state[done_key].append(dtag)
    elif live and mode == "events":
        try:
            from nostr_sdk import Event
            for ev in planned:
                if not Event.from_json(json.dumps(ev)).verify():
                    print("refusing: signature verification failed", file=sys.stderr)
                    return 2
        except Exception:
            print("refusing: signature verification failed", file=sys.stderr)
            return 2
        try:
            publish_live(relays, planned)
        except Exception:
            print("refusing: publish failed", file=sys.stderr)
            return 1
        out_rows = planned
        for ev in planned:
            if ev["id"] not in state[done_key]:
                state[done_key].append(ev["id"])
    else:
        # Dry-run audit rows carry no signature and no key material.
        if mode == "records":
            out_rows = [{"dry_run": True, "d": p["d"], "kind": p["kind"], "created_at": p["created_at"], "tags": p["tags"], "content": p["content"]} for p in planned]
            for p in planned:
                if p["d"] and p["d"] not in state[done_key]:
                    state[done_key].append(p["d"])
        else:
            out_rows = planned
            for ev in planned:
                if ev["id"] not in state[done_key]:
                    state[done_key].append(ev["id"])

    state["mode"] = mode
    state["source"] = os.path.abspath(src) if os.path.exists(src) else src
    state["planned"] = len(planned)
    state["skipped"] = skipped
    state["rejected"] = len(rejected)
    state["live"] = live
    try:
        save_state(args.state, state)
        _append_out(args.out_events, out_rows, truncate=fresh)
    except OSError:
        print("refusing: could not save checkpoint", file=sys.stderr)
        return 2

    print(f"dry-run={0 if live else 1} planned={len(planned)} skipped={skipped} rejected={len(rejected)} relays={len(relays) if live else 0} network={1 if live else 0}")
    return 0 if not rejected else 1


if __name__ == "__main__":
    sys.exit(main())
