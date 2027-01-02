"""Offline tests for the honest scout daemon. No live sites and no public relays."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import sys
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import bip340  # noqa: E402
import egress  # noqa: E402
import klicky_crawl  # noqa: E402
import klicky_scout  # noqa: E402
import publish_relay  # noqa: E402
from kinds import KIND_SCOUT_FULFILLMENT, KIND_SCOUT_NEED, KIND_SITE, NS  # noqa: E402

AGENT = "MattTestScout/0.1"
CONTACT = "https://klickymart.com"


def _key(tmp_path: Path) -> Path:
    path = tmp_path / "scout.nsec"
    assert klicky_crawl.main(["keygen", "--key-file", str(path)]) == 0
    return path


def _record(domain: str) -> dict:
    return {
        "d": domain,
        "v": "0.5-draft",
        "status": "crawled",
        "ts": 1796600000,
        "tos": "ok",
        "ua": f"{AGENT} Agent/MattTestScout (+{CONTACT})",
        "ag": 1,
        "pay": ["ln"],
        "ar": [],
    }


def _sign_need(seckey: bytes, domain: str, created_at: int) -> dict:
    return klicky_scout.fresh_need_event(seckey, domain, "checkout", None, None, created_at)


def _base(tmp_path: Path, key: Path, *extra: str) -> list[str]:
    return [
        "scout",
        "--once",
        "--agent-name", AGENT,
        "--contact", CONTACT,
        "--key-file", str(key),
        "--out-dir", str(tmp_path / "out"),
        *extra,
    ]


def test_parser_keeps_existing_subcommands():
    choices = klicky_crawl.build_parser()._subparsers._group_actions[0].choices
    for name in ("keygen", "crawl", "sign", "verify", "publish", "list-event", "request-freshness", "scout"):
        assert name in choices


def test_rejects_spoofed_ua_and_raw_nsec(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    called = {"n": 0}

    def boom(*_a, **_k):
        called["n"] += 1
        raise AssertionError("observe should not run")

    monkeypatch.setattr(klicky_scout, "observe_domain", boom)
    assert klicky_crawl.main(_base(tmp_path, key, "--domains", "example.com", "--agent-name", "Chrome/120.0")) == 2
    err = capsys.readouterr().err
    assert "browser-spoofing" in err
    assert called["n"] == 0

    raw = "nsec1" + ("q" * 58)
    assert klicky_crawl.main(_base(tmp_path, key, "--domains", "example.com", "--key-file", raw)) == 2
    captured = capsys.readouterr()
    assert raw not in captured.out and raw not in captured.err
    assert "raw secret" in captured.err
    assert called["n"] == 0


def test_rejects_private_ip_and_blocklisted_domains(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    called = []
    monkeypatch.setattr(klicky_scout, "observe_domain", lambda *a, **k: called.append(a) or _record(a[0]))
    rc = klicky_crawl.main(_base(
        tmp_path, key,
        "--domains", "127.0.0.1,10.0.0.1,localhost,example.local,wacaco.com",
    ))
    assert rc == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["observed"] == []
    assert called == []
    reasons = {row["domain"]: row["reason"] for row in summary["skipped"]}
    assert reasons["127.0.0.1"] == "invalid-domain"
    assert reasons["10.0.0.1"] == "invalid-domain"
    assert reasons["localhost"] == "invalid-domain"
    assert reasons["example.local"] == "egress"
    assert reasons["wacaco.com"] == "blocklist"


def test_cooldown_budget_and_allowlist_against_ten_key_flood(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    calls = []

    def fake_observe(domain, ua, ua_token, out_dir):
        calls.append(domain)
        return _record(domain)

    monkeypatch.setattr(klicky_scout, "observe_domain", fake_observe)
    monkeypatch.setattr(publish_relay, "_ws_publish", lambda *a, **k: (_ for _ in ()).throw(AssertionError("write socket")))
    real_public = egress.public_host

    def public_host(host, resolve=None):
        if str(host).endswith(".example"):
            return True
        return real_public(host, resolve)

    monkeypatch.setattr(klicky_scout.egress, "public_host", public_host)

    domains = [f"shop{i}.example" for i in range(5)]
    assert klicky_crawl.main(_base(tmp_path, key, "--domains", ",".join(domains), "--max-domains-per-cycle", "2")) == 0
    capsys.readouterr()
    assert calls == domains[:2]

    state_path = tmp_path / "out" / "scout-state.json"
    saved = json.loads(state_path.read_text())
    saved["last_observation"]["shop0.example"] = 1
    saved["cooldown"]["shop0.example"] = int(__import__("time").time())
    state_path.write_text(json.dumps(saved))
    assert klicky_crawl.main(_base(tmp_path, key, "--domains", "shop0.example", "--freshness-days", "1", "--max-domains-per-cycle", "2")) == 0
    second = json.loads(capsys.readouterr().out)
    assert calls == domains[:2]
    assert second["skipped"] == [{"domain": "shop0.example", "reason": "cooldown"}]
    assert not list((tmp_path / "out").glob(".km-tmp-*"))
    state = json.loads((tmp_path / "out" / "scout-state.json").read_text())
    assert state["v"] == 1 and "shop0.example" in state["cooldown"]

    keys = [bip340.generate_secret_bytes() for _ in range(10)]
    flood_domain = "flood.example"
    events = [_sign_need(sk, flood_domain, 1796601000 + i) for i, sk in enumerate(keys)]
    monkeypatch.setattr(publish_relay, "fetch_events", lambda *a, **k: events)
    calls.clear()
    allow = tmp_path / "allow.txt"
    allow.write_text("\n".join(bip340.xonly_pubkey(sk).hex() for sk in keys))
    out2 = tmp_path / "flood"
    assert klicky_crawl.main(_base(
        tmp_path, key,
        "--watch-needs",
        "--allow-requesters", str(allow),
        "--relay", "ws://127.0.0.1:9",
        "--out-dir", str(out2),
        "--state", str(tmp_path / "flood-state.json"),
    )) == 0
    capsys.readouterr()
    assert calls == [flood_domain]

    calls.clear()
    stranger = tmp_path / "strangers.txt"
    stranger.write_text(bip340.xonly_pubkey(bip340.generate_secret_bytes()).hex() + "\n")
    assert klicky_crawl.main(_base(
        tmp_path, key,
        "--watch-needs",
        "--allow-requesters", str(stranger),
        "--relay", "ws://127.0.0.1:9",
        "--out-dir", str(tmp_path / "denied"),
        "--state", str(tmp_path / "denied-state.json"),
    )) == 0
    denied = json.loads(capsys.readouterr().out)
    assert calls == []
    assert denied["observed"] == []


def test_dry_run_writes_linked_events_without_write_sockets(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    requester = bip340.generate_secret_bytes()
    need = _sign_need(requester, "example.com", 1796602222)
    monkeypatch.setattr(publish_relay, "fetch_events", lambda *a, **k: [need])
    monkeypatch.setattr(klicky_scout, "observe_domain", lambda domain, ua, token, out: _record(domain))
    writes = []
    monkeypatch.setattr(publish_relay, "_ws_publish", lambda *a, **k: writes.append(a) or True)

    out = tmp_path / "dry"
    assert klicky_crawl.main(_base(
        tmp_path, key,
        "--watch-needs",
        "--relay", "ws://127.0.0.1:9",
        "--out-dir", str(out),
        "--state", str(tmp_path / "dry-state.json"),
    )) == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["mode"] == "dry-run"
    assert writes == []
    lines = [json.loads(line) for line in (out / "events.ndjson").read_text().splitlines() if line.strip()]
    assert [ev["kind"] for ev in lines] == [KIND_SITE, KIND_SCOUT_FULFILLMENT]
    record, ful = lines
    assert bip340.verify_nostr_event(record, KIND_SITE)[0]
    assert bip340.verify_nostr_event(ful, KIND_SCOUT_FULFILLMENT)[0]
    assert ["L", NS] in record["tags"]
    tags = {t[0]: t[1] for t in ful["tags"] if len(t) >= 2 and t[0] != "a"}
    a_tags = [t[1] for t in ful["tags"] if len(t) >= 2 and t[0] == "a"]
    scout_pk = record["pubkey"]
    assert tags["e"] == need["id"]
    assert tags["p"] == need["pubkey"]
    assert a_tags == [f"{KIND_SITE}:{scout_pk}:example.com", f"{KIND_SCOUT_NEED}:{need['pubkey']}:example.com"]
    assert tags["d"] == "example.com" and tags["r"] == "example.com"
    assert "reward" not in tags


def _start_ok_relay():
    received = []
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    port = srv.getsockname()[1]
    stop = threading.Event()

    def recv_exact(conn, n):
        buf = bytearray()
        while len(buf) < n:
            chunk = conn.recv(n - len(buf))
            if not chunk:
                return None
            buf.extend(chunk)
        return bytes(buf)

    def send_text(conn, text):
        data = text.encode()
        hdr = bytearray([0x81, len(data)])
        conn.sendall(bytes(hdr) + data)

    def serve():
        srv.settimeout(0.2)
        while not stop.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                req = b""
                while b"\r\n\r\n" not in req:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    req += chunk
                key = ""
                for line in req.decode("latin1").split("\r\n"):
                    if line.lower().startswith("sec-websocket-key:"):
                        key = line.split(":", 1)[1].strip()
                accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
                conn.sendall(
                    f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n".encode()
                )
                header = recv_exact(conn, 2)
                if not header:
                    continue
                length = header[1] & 0x7F
                if length == 126:
                    length = struct.unpack("!H", recv_exact(conn, 2))[0]
                mask = recv_exact(conn, 4)
                payload = bytearray(recv_exact(conn, length) or b"")
                for i in range(len(payload)):
                    payload[i] ^= mask[i % 4]
                msg = json.loads(payload.decode())
                if msg[0] == "EVENT":
                    received.append(msg[1])
                    send_text(conn, json.dumps(["OK", msg[1]["id"], True, ""]))
            finally:
                conn.close()

    threading.Thread(target=serve, daemon=True).start()
    return port, received, stop, srv


def test_publish_sends_verified_events_and_persists_state(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    monkeypatch.setattr(klicky_scout, "observe_domain", lambda domain, ua, token, out: _record(domain))
    port, received, stop, srv = _start_ok_relay()
    state = tmp_path / "pub-state.json"
    try:
        rc = klicky_crawl.main(_base(
            tmp_path, key,
            "--domains", "example.com",
            "--relay", f"ws://127.0.0.1:{port}",
            "--publish",
            "--state", str(state),
            "--out-dir", str(tmp_path / "pub"),
        ))
        assert rc == 0
        summary = json.loads(capsys.readouterr().out)
        assert summary["mode"] == "publish" and summary["failed"] == 0 and summary["published"] == 1
        assert len(received) == 1
        assert received[0]["kind"] == KIND_SITE
        assert bip340.verify_nostr_event(received[0], KIND_SITE)[0]
        saved = json.loads(state.read_text())
        assert saved["cooldown"]["example.com"] > 0
        assert not list(tmp_path.glob(".km-tmp-*")) and not list((tmp_path / "pub").glob(".km-tmp-*"))
    finally:
        stop.set()
        srv.close()


def test_fetch_events_verifies_and_rejects_bad_urls(tmp_path):
    good_key = bip340.generate_secret_bytes()
    good = _sign_need(good_key, "example.com", 1796603333)
    bad = dict(good)
    bad["sig"] = ("0" if good["sig"][0] != "0" else "1") + good["sig"][1:]
    received_filters = []

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]

    def recv_exact(conn, n):
        buf = bytearray()
        while len(buf) < n:
            chunk = conn.recv(n - len(buf))
            if not chunk:
                return None
            buf.extend(chunk)
        return bytes(buf)

    def send_text(conn, obj):
        data = json.dumps(obj).encode()
        hdr = bytearray([0x81])
        if len(data) < 126:
            hdr.append(len(data))
        elif len(data) < 65536:
            hdr.append(126)
            hdr.extend(struct.pack("!H", len(data)))
        else:
            hdr.append(127)
            hdr.extend(struct.pack("!Q", len(data)))
        conn.sendall(bytes(hdr) + data)

    def serve():
        conn, _ = srv.accept()
        try:
            req = b""
            while b"\r\n\r\n" not in req:
                req += conn.recv(4096)
            key = ""
            for line in req.decode("latin1").split("\r\n"):
                if line.lower().startswith("sec-websocket-key:"):
                    key = line.split(":", 1)[1].strip()
            accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
            conn.sendall(
                f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n".encode()
            )
            header = recv_exact(conn, 2)
            length = header[1] & 0x7F
            if length == 126:
                length = struct.unpack("!H", recv_exact(conn, 2))[0]
            elif length == 127:
                length = struct.unpack("!Q", recv_exact(conn, 8))[0]
            mask = recv_exact(conn, 4)
            payload = bytearray(recv_exact(conn, length))
            for i in range(len(payload)):
                payload[i] ^= mask[i % 4]
            msg = json.loads(payload.decode())
            received_filters.append(msg[2])
            send_text(conn, ["EVENT", msg[1], bad])
            send_text(conn, ["EVENT", msg[1], good])
            send_text(conn, ["EOSE", msg[1]])
        finally:
            conn.close()

    threading.Thread(target=serve, daemon=True).start()
    try:
        got = publish_relay.fetch_events(
            f"ws://127.0.0.1:{port}",
            {"kinds": [KIND_SCOUT_NEED], "#L": [NS], "authors": ["ab" * 32] * 5},
            timeout_s=5,
        )
    finally:
        srv.close()
    assert [ev["id"] for ev in got] == [good["id"]]
    assert received_filters[0]["kinds"] == [KIND_SCOUT_NEED]
    with pytest.raises(publish_relay.RelayURLError):
        publish_relay.fetch_events("ws://relay.example", {"kinds": [KIND_SCOUT_NEED]})
    with pytest.raises(publish_relay.RelayURLError):
        publish_relay.fetch_events("http://127.0.0.1/ws", {"kinds": [KIND_SCOUT_NEED]})


def test_since_overlap_and_cooldown_saved_before_publish(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    state = tmp_path / "overlap-state.json"
    state.write_text(json.dumps({"v": 1, "cooldown": {}, "last_observation": {}, "needs_since": 10000, "handled_need_ids": [], "deferred_needs": []}))
    seen = {}

    def fetch(_relay, filt, timeout_s=15, max_events=100):
        seen["since"] = filt["since"]
        return []

    monkeypatch.setattr(publish_relay, "fetch_events", fetch)
    monkeypatch.setattr(klicky_scout, "observe_domain", lambda domain, ua, token, out: _record(domain))

    def boom(*_a, **_k):
        saved = json.loads(state.read_text())
        assert saved["cooldown"]["example.com"] > 0
        raise RuntimeError("publish failed")

    monkeypatch.setattr(publish_relay, "_ws_publish", boom)
    rc = klicky_crawl.main(_base(
        tmp_path, key,
        "--watch-needs",
        "--domains", "example.com",
        "--relay", "ws://127.0.0.1:9",
        "--publish",
        "--state", str(state),
        "--out-dir", str(tmp_path / "overlap-out"),
        "--freshness-days", "1",
    ))
    assert rc == 1
    assert seen["since"] == 9400
    saved = json.loads(state.read_text())
    assert saved["cooldown"]["example.com"] > 0
    assert saved["needs_since"] == 10000


def test_handled_ids_drop_oldest_not_low_hex(tmp_path):
    ids = [f"{i:04x}" + "ab" * 30 for i in range(5001)]
    state = {"v": 1, "cooldown": {}, "last_observation": {}, "needs_since": 0, "handled_need_ids": ids, "deferred_needs": []}
    path = tmp_path / "handled.json"
    klicky_scout.save_state(str(path), state)
    saved = json.loads(path.read_text())
    assert len(saved["handled_need_ids"]) == 5000
    assert saved["handled_need_ids"][0] == ids[1]
    assert saved["handled_need_ids"][-1] == ids[-1]
    assert ids[0] not in saved["handled_need_ids"]


def test_lock_file_busy_exits_3_without_crawling(tmp_path, capsys, monkeypatch):
    import fcntl
    key = _key(tmp_path)
    capsys.readouterr()
    called = []
    monkeypatch.setattr(klicky_scout, "observe_domain", lambda *a, **k: called.append(a) or _record(a[0]))
    state = tmp_path / "lock-state.json"
    state.write_text(json.dumps({"v": 1, "cooldown": {}, "last_observation": {}, "needs_since": 0, "handled_need_ids": ["keep"], "deferred_needs": []}))
    lock = tmp_path / "scout.lock"
    fd = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        rc = klicky_crawl.main(_base(
            tmp_path, key,
            "--domains", "example.com",
            "--state", str(state),
            "--lock-file", str(lock),
            "--out-dir", str(tmp_path / "locked"),
        ))
        assert rc == 3
        assert called == []
        assert json.loads(state.read_text())["handled_need_ids"] == ["keep"]
        assert lock.exists()
        captured = capsys.readouterr()
        assert "lock busy" in captured.err
        rc_json = klicky_crawl.main(_base(
            tmp_path, key,
            "--domains", "example.com",
            "--state", str(state),
            "--lock-file", str(lock),
            "--out-dir", str(tmp_path / "locked-json"),
            "--json",
        ))
        assert rc_json == 3
        err = capsys.readouterr()
        assert json.loads(err.out)["exit"] == 3
    finally:
        os.close(fd)


def test_request_freshness_is_dry_run_by_default(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    monkeypatch.setattr(publish_relay, "_ws_publish", lambda *a, **k: (_ for _ in ()).throw(AssertionError("write")))
    out = tmp_path / "need.json"
    assert klicky_crawl.main([
        "request-freshness",
        "--domain", "example.com",
        "--scope", "402",
        "--reward", "a coffee",
        "--max-age-s", "3600",
        "--key-file", str(key),
        "--out", str(out),
        "--created-at", "1796600000",
    ]) == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["mode"] == "dry-run" and summary["kind"] == KIND_SCOUT_NEED
    ev = json.loads(out.read_text())
    assert bip340.verify_nostr_event(ev, KIND_SCOUT_NEED)[0]
    assert ["l", "scout-need", "klickymart"] in ev["tags"]
    assert ["d", "example.com"] in ev["tags"] and ["r", "example.com"] in ev["tags"]
    assert klicky_crawl.main([
        "request-freshness", "--domain", "wacaco.com", "--key-file", str(key),
    ]) == 2


def test_egress_skip_backoff_prevents_repeat_probes_and_prunes_on_save(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    state_path = tmp_path / "backoff-state.json"
    out_dir = tmp_path / "backoff-out"
    public_calls: list[str] = []
    allow_dead = {"ok": False}

    def fake_public(host, resolve=None):
        public_calls.append(host)
        if host == "dead.example":
            return allow_dead["ok"]
        return True

    observed: list[str] = []
    monkeypatch.setattr(klicky_scout.egress, "public_host", fake_public)
    monkeypatch.setattr(klicky_scout, "observe_domain", lambda d, *_a: observed.append(d) or _record(d))
    monkeypatch.setattr(publish_relay, "_ws_publish", lambda *a, **k: (_ for _ in ()).throw(AssertionError("write socket")))

    # Invalid --egress-backoff-s bounds fail fast with exit 2.
    assert klicky_crawl.main(_base(tmp_path, key, "--domains", "dead.example", "--egress-backoff-s", "100")) == 2
    assert klicky_crawl.main(_base(tmp_path, key, "--domains", "dead.example", "--egress-backoff-s", "999999")) == 2
    capsys.readouterr()

    # Cycle 1: egress failure records skip_backoff.
    rc1 = klicky_crawl.main(_base(
        tmp_path, key,
        "--domains", "dead.example",
        "--egress-backoff-s", "7200",
        "--state", str(state_path),
        "--out-dir", str(out_dir),
    ))
    assert rc1 == 0
    s1 = json.loads(capsys.readouterr().out)
    assert s1["skipped"] == [{"domain": "dead.example", "reason": "egress"}]
    assert public_calls == ["dead.example"]
    saved = json.loads(state_path.read_text())
    assert saved["skip_backoff"]["dead.example"] > int(__import__("time").time())

    # Cycle 2: maintenance domain skips via backoff WITHOUT calling egress.public_host().
    public_calls.clear()
    rc2 = klicky_crawl.main(_base(
        tmp_path, key,
        "--domains", "dead.example",
        "--egress-backoff-s", "7200",
        "--state", str(state_path),
        "--out-dir", str(out_dir),
    ))
    assert rc2 == 0
    s2 = json.loads(capsys.readouterr().out)
    assert s2["skipped"] == [{"domain": "dead.example", "reason": "backoff"}]
    assert public_calls == []
    assert observed == []

    # Expire backoff and allow host: cycle 3 probes cleanly and prunes expired entries.
    saved["skip_backoff"]["dead.example"] = 1
    saved["skip_backoff"]["stale.example"] = 1
    state_path.write_text(json.dumps(saved))
    allow_dead["ok"] = True
    rc3 = klicky_crawl.main(_base(
        tmp_path, key,
        "--domains", "dead.example",
        "--state", str(state_path),
        "--out-dir", str(out_dir),
    ))
    assert rc3 == 0
    s3 = json.loads(capsys.readouterr().out)
    assert s3["observed"] == ["dead.example"]
    assert observed == ["dead.example"]
    saved3 = json.loads(state_path.read_text())
    assert "dead.example" not in saved3["skip_backoff"]
    assert "stale.example" not in saved3["skip_backoff"]

    # save_state prunes expired entries and caps skip_backoff at 5000 (oldest dropped deterministically).
    now = 1_800_000_000
    big_backoff = {f"d{i:04d}.example": now + 1 + i for i in range(5005)}
    big_backoff["expired.example"] = now
    cap_path = tmp_path / "cap-state.json"
    klicky_scout.save_state(str(cap_path), {"v": 1, "skip_backoff": big_backoff}, now=now)
    capped = json.loads(cap_path.read_text())["skip_backoff"]
    assert len(capped) == 5000
    assert "expired.example" not in capped
    assert "d0000.example" not in capped
    assert "d0004.example" not in capped
    assert "d0005.example" in capped
    assert "d5004.example" in capped


def test_observe_domain_exception_sets_cooldown_and_backoff(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    state_path = tmp_path / "obs-fail-state.json"
    out_dir = tmp_path / "obs-fail-out"
    obs_calls: list[str] = []
    public_calls: list[str] = []

    def fake_public(host, resolve=None):
        public_calls.append(host)
        return True

    def failing_observe(domain, *_a):
        obs_calls.append(domain)
        raise RuntimeError("page timeout")

    monkeypatch.setattr(klicky_scout.egress, "public_host", fake_public)
    monkeypatch.setattr(klicky_scout, "observe_domain", failing_observe)

    rc1 = klicky_crawl.main(_base(
        tmp_path, key,
        "--domains", "flaky.example",
        "--domain-cooldown-s", "3600",
        "--state", str(state_path),
        "--out-dir", str(out_dir),
    ))
    assert rc1 == 0
    s1 = json.loads(capsys.readouterr().out)
    assert s1["observed"] == []
    assert s1["skipped"] == [{"domain": "flaky.example", "reason": "observation:RuntimeError"}]
    saved = json.loads(state_path.read_text())
    assert saved["cooldown"]["flaky.example"] > 0
    assert saved["skip_backoff"]["flaky.example"] >= saved["cooldown"]["flaky.example"] + 3600

    # Immediate next cycle skips via backoff without re-probing or calling observe_domain again.
    obs_calls.clear()
    public_calls.clear()
    rc2 = klicky_crawl.main(_base(
        tmp_path, key,
        "--domains", "flaky.example",
        "--domain-cooldown-s", "3600",
        "--state", str(state_path),
        "--out-dir", str(out_dir),
    ))
    assert rc2 == 0
    s2 = json.loads(capsys.readouterr().out)
    assert s2["skipped"] == [{"domain": "flaky.example", "reason": "backoff"}]
    assert obs_calls == []
    assert public_calls == []


def test_load_work_feed_domains_priority_cap_validation_and_token_safety(tmp_path, capsys, monkeypatch):
    import io
    import urllib.error
    import urllib.request

    # Local NDJSON: conflict before slack, spotcheck/invalid/www ignored, deduped, capped at 100.
    lines = [
        json.dumps({"bucket": "slack", "domain": "slack1.example"}),
        json.dumps({"bucket": "spotcheck", "domain": "spot.example"}),
        json.dumps({"bucket": "conflict", "domain": "conflict1.example"}),
        json.dumps({"bucket": "conflict", "domain": "slack1.example"}),
        json.dumps({"bucket": "slack", "domain": "www.nope.example"}),
        json.dumps({"bucket": "slack", "domain": "127.0.0.1"}),
        json.dumps({"bucket": "unknown", "domain": "other.example"}),
        "not-json",
    ]
    for i in range(120):
        lines.append(json.dumps({"bucket": "slack", "domain": f"s{i:03d}.example"}))
    feed_file = tmp_path / "work.ndjson"
    feed_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

    domains = klicky_scout.load_work_feed_domains(str(feed_file))
    assert len(domains) == 100
    assert domains[:2] == ["conflict1.example", "slack1.example"]
    assert "spot.example" not in domains
    assert "www.nope.example" not in domains
    assert "127.0.0.1" not in domains
    assert "other.example" not in domains

    # Reject non-https remote URLs and private literal hosts.
    for bad in (
        "http://klickymart.com/submit/swarm-work.ndjson",
        "ftp://klickymart.com/work.ndjson",
        "file:///etc/passwd",
        "https://user:pass@klickymart.com/work.ndjson",
        "https://127.0.0.1/work.ndjson",
        "https://localhost/work.ndjson",
        str(tmp_path / "missing.ndjson"),
    ):
        with pytest.raises(ValueError):
            klicky_scout.load_work_feed_domains(bad)

    # Reject unreadable/missing token file and raw --token on CLI without echoing secret.
    with pytest.raises(ValueError):
        klicky_scout.load_work_feed_domains(str(feed_file), token_file=str(tmp_path / "no-such-token"))
    key = _key(tmp_path)
    capsys.readouterr()
    raw_cli = "km-cli-fixture-token-999"
    rc_raw = klicky_crawl.main(_base(tmp_path, key, "--domains", "example.com", "--token", raw_cli))
    assert rc_raw == 2
    cap = capsys.readouterr()
    assert raw_cli not in cap.out and raw_cli not in cap.err

    # Remote https:// feed sends Bearer token from file and never leaks token on HTTP errors.
    fixture_bearer = "km-work-feed-fixture-xyz123"
    tok_file = tmp_path / "ingest.token"
    tok_file.write_text(fixture_bearer + "\n", encoding="utf-8")
    monkeypatch.setattr(klicky_scout.egress, "public_host", lambda host, resolve=None: host == "klickymart.com")

    seen_auth: list[str | None] = []

    class _FakeResp:
        def __init__(self, body: bytes):
            self._buf = io.BytesIO(body)

        def read(self, n: int = -1) -> bytes:
            return self._buf.read(n)

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake_open_ok(req, timeout_s=15.0):
        seen_auth.append(req.get_header("Authorization"))
        return _FakeResp(b'{"bucket":"conflict","domain":"c1.example"}\n{"bucket":"spotcheck","domain":"skip.example"}\n')

    monkeypatch.setattr(klicky_scout, "_open_work_feed_url", fake_open_ok)
    assert klicky_scout.load_work_feed_domains("https://klickymart.com/submit/swarm-work.ndjson", token_file=str(tok_file)) == ["c1.example"]
    assert seen_auth == [f"Bearer {fixture_bearer}"]

    def fake_open_err(req, timeout_s=15.0):
        raise urllib.error.HTTPError(req.full_url, 502, f"bad gateway {fixture_bearer}", {}, io.BytesIO(fixture_bearer.encode()))

    monkeypatch.setattr(klicky_scout, "_open_work_feed_url", fake_open_err)
    with pytest.raises(RuntimeError) as exc_info:
        klicky_scout.load_work_feed_domains("https://klickymart.com/submit/swarm-work.ndjson", token_file=str(tok_file))
    assert fixture_bearer not in str(exc_info.value)

    # Redirect handler blocks private IPs / http downgrades and strips Authorization cross-origin.
    handler = klicky_scout._SafeHttpsRedirectHandler()
    orig_req = urllib.request.Request("https://klickymart.com/submit/swarm-work.ndjson", headers={"Authorization": f"Bearer {fixture_bearer}"})
    with pytest.raises(egress.EgressRefused):
        handler.redirect_request(orig_req, None, 302, "Found", {}, "https://127.0.0.1/secret")
    with pytest.raises(egress.EgressRefused):
        handler.redirect_request(orig_req, None, 302, "Found", {}, "http://klickymart.com/plain")
    monkeypatch.setattr(klicky_scout.egress, "public_host", lambda host, resolve=None: host in {"klickymart.com", "other.example"})
    cross = handler.redirect_request(orig_req, None, 302, "Found", {}, "https://other.example/work.ndjson")
    assert cross is not None
    assert cross.get_header("Authorization") is None


def test_run_cycle_priority_needs_then_work_feed_then_domains_and_soft_fail(tmp_path, capsys, monkeypatch):
    key = _key(tmp_path)
    capsys.readouterr()
    requester = bip340.generate_secret_bytes()
    need = _sign_need(requester, "need.example", 1796605555)
    monkeypatch.setattr(publish_relay, "fetch_events", lambda *a, **k: [need])
    monkeypatch.setattr(publish_relay, "_ws_publish", lambda *a, **k: (_ for _ in ()).throw(AssertionError("write socket")))
    monkeypatch.setattr(klicky_scout.egress, "public_host", lambda host, resolve=None: str(host).endswith(".example") or host == "klickymart.com")

    observed: list[str] = []
    monkeypatch.setattr(klicky_scout, "observe_domain", lambda d, *_a: observed.append(d) or _record(d))

    feed_file = tmp_path / "swarm-work.ndjson"
    feed_file.write_text(
        "\n".join([
            json.dumps({"bucket": "slack", "domain": "slack.example"}),
            json.dumps({"bucket": "spotcheck", "domain": "spot.example"}),
            json.dumps({"bucket": "conflict", "domain": "conflict.example"}),
            json.dumps({"bucket": "slack", "domain": "fresh.example"}),
        ]) + "\n",
        encoding="utf-8",
    )
    domains_file = tmp_path / "domains.txt"
    domains_file.write_text("maint.example\n", encoding="utf-8")
    state_path = tmp_path / "prio-state.json"
    now = int(__import__("time").time())
    state_path.write_text(json.dumps({
        "v": 1,
        "cooldown": {},
        "last_observation": {"fresh.example": now - 60},
        "skip_backoff": {},
        "needs_since": 0,
        "handled_need_ids": [],
        "deferred_needs": [],
    }))

    rc = klicky_crawl.main(_base(
        tmp_path, key,
        "--watch-needs",
        "--relay", "ws://127.0.0.1:9",
        "--work-feed", str(feed_file),
        "--domains-file", str(domains_file),
        "--max-domains-per-cycle", "3",
        "--state", str(state_path),
        "--out-dir", str(tmp_path / "prio-out"),
    ))
    assert rc == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["mode"] == "dry-run"
    assert summary["observed"] == ["need.example", "conflict.example", "slack.example"]
    assert observed == ["need.example", "conflict.example", "slack.example"]
    assert "fresh.example" not in observed
    assert "spot.example" not in observed

    # Remote work-feed 5xx fails soft in run_cycle and still runs --domains-file without leaking token.
    observed.clear()
    fixture_soft = "km-soft-fail-fixture-999"
    tok_file = tmp_path / "soft.token"
    tok_file.write_text(fixture_soft + "\n", encoding="utf-8")
    monkeypatch.setattr(klicky_scout, "_open_work_feed_url", lambda *a, **k: (_ for _ in ()).throw(RuntimeError(f"503 {fixture_soft}")))
    rc_soft = klicky_crawl.main(_base(
        tmp_path, key,
        "--work-feed", "https://klickymart.com/submit/swarm-work.ndjson",
        "--token-file", str(tok_file),
        "--domains-file", str(domains_file),
        "--state", str(tmp_path / "soft-state.json"),
        "--out-dir", str(tmp_path / "soft-out"),
    ))
    assert rc_soft == 0
    captured = capsys.readouterr()
    assert fixture_soft not in captured.out and fixture_soft not in captured.err
    assert "skip work-feed: RuntimeError" in captured.err
    assert json.loads(captured.out)["observed"] == ["maint.example"]
