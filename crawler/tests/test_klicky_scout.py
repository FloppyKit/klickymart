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
