"""Tests for klicky-crawl CLI, BIP-340 stdlib fallback, honest UA, and NIP-51 list-event."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import stat
import struct
import threading
import pytest

import bip340
import klicky_crawl
from kinds import KIND_SITE, NS


def test_bip340_roundtrip_and_tamper():
    sk = bip340.generate_secret_bytes()
    pk = bip340.xonly_pubkey(sk)
    assert len(pk) == 32
    nsec = bip340.encode_nsec(sk)
    npub = bip340.encode_npub(pk)
    assert nsec.startswith("nsec1")
    assert npub.startswith("npub1")
    assert bip340.parse_secret_bytes(nsec) == sk
    assert bip340.parse_pubkey_hex(npub) == pk.hex()

    ev = bip340.sign_nostr_event(sk, KIND_SITE, [["d", "example.com"], ["L", NS]], "{\"d\":\"example.com\"}", created_at=1796828274)
    ok, reason = bip340.verify_nostr_event(ev, KIND_SITE)
    assert ok, reason

    # Flip one nibble in sig -> rejected
    bad_sig = dict(ev)
    bad_sig["sig"] = ("0" if ev["sig"][0] != "0" else "1") + ev["sig"][1:]
    ok2, reason2 = bip340.verify_nostr_event(bad_sig, KIND_SITE)
    assert not ok2 and reason2 == "bad_sig"

    # Tamper content -> id mismatch
    bad_content = dict(ev)
    bad_content["content"] = "{\"d\":\"evil.com\"}"
    ok3, reason3 = bip340.verify_nostr_event(bad_content, KIND_SITE)
    assert not ok3 and reason3 == "id_mismatch"


def test_keygen_permissions_no_overwrite_and_never_prints_nsec(tmp_path, capsys):
    key_path = tmp_path / "keys" / "op.nsec"
    rc = klicky_crawl.main(["keygen", "--key-file", str(key_path)])
    assert rc == 0
    captured = capsys.readouterr()
    assert "nsec1" not in captured.out
    assert "nsec1" not in captured.err
    out = json.loads(captured.out)
    assert out["npub"].startswith("npub1")
    assert len(out["pubkey"]) == 64

    mode = stat.S_IMODE(os.stat(key_path).st_mode)
    assert mode == 0o600
    assert key_path.read_text().strip().startswith("nsec1")
    assert key_path.with_suffix(".npub").read_text().strip() == out["npub"]

    # Refuses overwrite without --force
    rc2 = klicky_crawl.main(["keygen", "--key-file", str(key_path)])
    assert rc2 == 1


def test_rejects_raw_secret_as_key_file():
    sk = bip340.generate_secret_bytes()
    nsec = bip340.encode_nsec(sk)
    with pytest.raises(ValueError, match="never a raw secret"):
        klicky_crawl.resolve_key_path(nsec)
    with pytest.raises(ValueError, match="never a raw secret"):
        klicky_crawl.resolve_key_path("11" * 32)


def test_honest_operator_ua_validation():
    ua, tok = klicky_crawl.build_operator_ua("MyShopBot/0.3", "https://example.org/bot")
    assert ua == "MyShopBot/0.3 Agent/MyShopBot (+https://example.org/bot)"
    assert tok == "MyShopBot"

    for spoof in ("Mozilla/5.0", "Chrome/120.0", "Safari/17", "AppleWebKit/537", "Gecko/20100101"):
        with pytest.raises(ValueError, match="browser-spoofing"):
            klicky_crawl.build_operator_ua(spoof)

    with pytest.raises(ValueError, match="contact"):
        klicky_crawl.build_operator_ua("GoodBot/1.0", "javascript:alert(1)")


def test_sign_verify_and_list_event_end_to_end(tmp_path, capsys):
    key_path = tmp_path / "op.nsec"
    assert klicky_crawl.main(["keygen", "--key-file", str(key_path)]) == 0
    meta = json.loads(capsys.readouterr().out)

    rec = {
        "d": "roasters.example",
        "name": "Example Roasters",
        "url": "https://roasters.example/?session=secret123",
        "v": "0.5-draft",
        "status": "crawled",
        "ts": 1796828274,
        "tos": "ok",
        "ag": 2,
        "pay": ["ln", "card"],
        "guest": True,
        "cat": ["food"],
        "ar": [],
    }
    rec_path = tmp_path / "records.ndjson"
    ev_path = tmp_path / "events.ndjson"
    rec_path.write_text(json.dumps(rec) + "\n")

    assert klicky_crawl.main(["sign", str(rec_path), "--out", str(ev_path), "--key-file", str(key_path)]) == 0
    sign_out = json.loads(capsys.readouterr().out)
    assert sign_out["signed"] == 1
    assert sign_out["pubkey"] == meta["pubkey"]

    # URL token stripped before signing
    signed_ev = json.loads(ev_path.read_text().strip())
    assert "secret123" not in signed_ev["content"]
    assert ["L", "klickymart"] in signed_ev["tags"]

    # Verify passes (both hex and npub)
    assert klicky_crawl.main(["verify", str(ev_path), "--pubkey", meta["npub"]]) == 0
    ver_out = json.loads(capsys.readouterr().out)
    assert ver_out["valid"] == 1 and ver_out["error_count"] == 0

    # Wrong pubkey fails verify
    other_pub = bip340.xonly_pubkey(bip340.generate_secret_bytes()).hex()
    assert klicky_crawl.main(["verify", str(ev_path), "--pubkey", other_pub]) == 1
    capsys.readouterr()

    # NIP-51 kind-30000 list-event
    list_path = tmp_path / "crawlers.json"
    assert klicky_crawl.main([
        "list-event",
        "--pubkeys", f"{meta["npub"]},{other_pub},{meta["pubkey"]}",
        "--d", "klickymart-crawlers",
        "--title", "Community Crawlers",
        "--key-file", str(key_path),
        "--out", str(list_path),
    ]) == 0
    list_out = json.loads(capsys.readouterr().out)
    assert list_out["coordinate"] == f"30000:{meta["pubkey"]}:klickymart-crawlers"
    assert list_out["crawlers"] == 2
    list_ev = json.loads(list_path.read_text().strip())
    ok, reason = bip340.verify_nostr_event(list_ev, 30000)
    assert ok, reason
    p_tags = [t[1] for t in list_ev["tags"] if t[0] == "p"]
    assert p_tags == [meta["pubkey"], other_pub]
    assert ["L", "klickymart"] in list_ev["tags"]


def _start_mock_relay():
    received = []
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    port = srv.getsockname()[1]
    stop = threading.Event()

    def _recv_exact(conn, n):
        buf = bytearray()
        while len(buf) < n:
            chunk = conn.recv(n - len(buf))
            if not chunk:
                return None
            buf.extend(chunk)
        return bytes(buf)

    def _send_text(conn, text):
        data = text.encode("utf-8")
        hdr = bytearray([0x81])
        if len(data) < 126:
            hdr.append(len(data))
        else:
            hdr.append(126)
            hdr.extend(struct.pack("!H", len(data)))
        conn.sendall(bytes(hdr) + data)

    def _serve():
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
                h = _recv_exact(conn, 2)
                if not h:
                    continue
                masked = bool(h[1] & 0x80)
                length = h[1] & 0x7F
                if length == 126:
                    length = struct.unpack("!H", _recv_exact(conn, 2))[0]
                elif length == 127:
                    length = struct.unpack("!Q", _recv_exact(conn, 8))[0]
                mask = _recv_exact(conn, 4) if masked else b""
                payload = bytearray(_recv_exact(conn, length) or b"")
                if masked:
                    for i in range(len(payload)):
                        payload[i] ^= mask[i % 4]
                msg = json.loads(payload.decode("utf-8"))
                if isinstance(msg, list) and msg[0] == "EVENT":
                    ev = msg[1]
                    received.append(ev)
                    _send_text(conn, json.dumps(["OK", ev["id"], True, ""]))
            finally:
                conn.close()

    t = threading.Thread(target=_serve, daemon=True)
    t.start()
    return port, received, stop, srv


def test_publish_dry_run_default_and_live_loopback(tmp_path, capsys):
    key_path = tmp_path / "op.nsec"
    assert klicky_crawl.main(["keygen", "--key-file", str(key_path)]) == 0
    capsys.readouterr()

    ev_path = tmp_path / "events.ndjson"
    rec = {"d": "shop.example", "v": "0.5-draft", "status": "crawled", "ts": 1796828274, "tos": "ok", "ag": 1, "pay": ["btc"], "ar": []}
    rec_path = tmp_path / "rec.ndjson"
    rec_path.write_text(json.dumps(rec) + "\n")
    assert klicky_crawl.main(["sign", str(rec_path), "--out", str(ev_path), "--key-file", str(key_path)]) == 0
    capsys.readouterr()

    # Dry-run default (no sockets, exits 0)
    assert klicky_crawl.main(["publish", str(ev_path)]) == 0
    dry = json.loads(capsys.readouterr().out)
    assert dry["mode"] == "dry-run" and dry["events"] == 1

    # Non-loopback ws:// rejected
    assert klicky_crawl.main(["publish", str(ev_path), "--relay", "ws://169.254.169.254/"]) == 2
    capsys.readouterr()

    # Live loopback publish
    port, received, stop, srv = _start_mock_relay()
    try:
        rc = klicky_crawl.main(["publish", str(ev_path), "--relay", f"ws://127.0.0.1:{port}", "--publish"])
        assert rc == 0
        pub = json.loads(capsys.readouterr().out)
        assert pub["mode"] == "publish" and pub["ok"] == 1 and pub["failed"] == 0
        assert len(received) == 1
        assert received[0]["kind"] == KIND_SITE
    finally:
        stop.set()
        srv.close()
