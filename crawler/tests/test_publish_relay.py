"""Tests for crawler/publish_relay.py. No key file and no live external relay.

The loopback cases speak RFC 6455 to 127.0.0.1 only, so they do not need DNS.
"""
import base64
import hashlib
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import publish_relay as pr  # noqa: E402

BASE = {
    "d": "example-store.com", "cat": ["elec"], "v": "0.3-draft", "ts": 1793291247,
    "ua": "ExampleMapBot/0.2 (+https://example.org/bot; bot@example.org)",
    "vantage": {"ip": "single-datacenter"}, "status": "crawled", "tos": "ok", "name": "Example Store",
    "ag": 3, "co": 2, "guest": True, "kyc": "none-stated", "btc": 3, "btc_any": True, "btc_priv": ["noacct"],
    "pay": ["card", "ln"], "ar": [], "anw": None,
}


def _record(domain, ts=1793291247):
    r = dict(BASE)
    r["d"] = domain
    r["ts"] = ts
    return r


class UrlValidation(unittest.TestCase):
    def test_allows_wss_and_local_ws_only(self):
        self.assertEqual(pr.validate_relay_url("wss://relay.klickymart.com"), "wss://relay.klickymart.com")
        self.assertEqual(pr.validate_relay_url("wss://relay.klickymart.com/"), "wss://relay.klickymart.com/")
        self.assertEqual(pr.validate_relay_url("ws://127.0.0.1:7777"), "ws://127.0.0.1:7777")
        self.assertEqual(pr.validate_relay_url("ws://localhost/"), "ws://localhost/")
        self.assertEqual(pr.validate_relay_url("ws://[::1]:7777"), "ws://[::1]:7777")
        self.assertEqual(pr.validate_relay_url("wss://relay.klickymart.com:443"), "wss://relay.klickymart.com:443")
        for bad in (
            "wss://user:pass@relay.klickymart.com",
            "wss://user@relay.klickymart.com",
            "ws://relay.klickymart.com",
            "ws://127.0.0.1.evil",
            "http://relay.klickymart.com",
            "wss://relay.klickymart.com?x=1",
            "wss://relay.klickymart.com#frag",
            "wss://relay.klickymart.com\n",
            "wss://relay.klickymart.com\r",
            "wss://ok.example/\x00",
            "wss://ok.example/\x1b",
            "",
            "not a url",
            "wss://relay.example:abc",
            "wss://relay.example:99999",
            "wss://relay\\evil",
            "wss://user:pass@relay.example",
            "wss://relay.example\r\n",
            "wss://relay.example\\r\\n",
            "ws://relay.example",
            "wss://relay.example:0",
            " ws://127.0.0.1",
        ):
            with self.assertRaises(pr.RelayURLError, msg=repr(bad)):
                pr.validate_relay_url(bad)

    def test_rejects_malformed_authority_explicitly(self):
        for bad in (
            "wss://relay.example:abc",
            "wss://relay.example:99999",
            "wss://relay\\evil",
            "wss://user:pass@relay.example",
            "wss://relay.example\r\n",
            "ws://relay.example",
        ):
            with self.assertRaises(pr.RelayURLError, msg=repr(bad)):
                pr.validate_relay_url(bad)


class Namespace(unittest.TestCase):
    def test_records_plan_under_klickymart(self):
        plan = pr.plan_record(_record("example-store.com"))
        self.assertEqual(pr.l_values(plan["tags"]), ["klickymart"])
        self.assertIn(["L", "klickymart"], plan["tags"])

    def test_presigned_rejects_other_namespace_and_bad_id(self):
        good_tags = [["d", "example-store.com"], ["L", "klickymart"]]
        ev = {
            "id": "aa" * 32, "pubkey": "bb" * 32, "sig": "cc" * 64,
            "kind": 31420, "created_at": 1, "tags": good_tags, "content": "{}",
        }
        ev["id"] = pr.canonical_event_id(ev)
        pr.event_integrity(ev)
        other = dict(ev, tags=[["L", "nip-xx"]], id=None)
        other["id"] = pr.canonical_event_id(other)
        with self.assertRaises(ValueError):
            pr.event_integrity(other)
        tampered = dict(ev, content="{} ")
        with self.assertRaises(ValueError):
            pr.event_integrity(tampered)


class DryRun(unittest.TestCase):
    def test_dry_run_is_default_and_opens_no_socket_or_key(self):
        opened = []
        real_open = open

        def tracking(path, *a, **k):
            opened.append(str(path))
            return real_open(path, *a, **k)

        def boom(*a, **k):
            raise AssertionError("network")

        real_cc = socket.create_connection
        socket.create_connection = boom
        pr.read_key_material = lambda: (_ for _ in ()).throw(AssertionError("key read"))
        try:
            with tempfile.TemporaryDirectory() as d:
                rec = Path(d) / "records.ndjson"
                rec.write_text(json.dumps(_record("example-store.com")) + "\n" + json.dumps(_record("other.example")) + "\n")
                state = Path(d) / "state.json"
                out = Path(d) / "out.ndjson"
                rc = pr.main(["--records", str(rec), "--state", str(state), "--out-events", str(out), "--relay", "wss://relay.klickymart.com", "--limit", "1"])
                self.assertEqual(rc, 0)
                saved = json.loads(state.read_text())
                self.assertEqual(saved["done"], ["example-store.com"])
                self.assertEqual(saved["live"], False)
                self.assertFalse((str(state) + ".tmp") in os.listdir(d) or Path(str(state) + ".tmp").exists())
                rc2 = pr.main(["--records", str(rec), "--state", str(state), "--out-events", str(out)])
                self.assertEqual(rc2, 0)
                saved2 = json.loads(state.read_text())
                self.assertEqual(saved2["done"], ["example-store.com", "other.example"])
                self.assertEqual(saved2["skipped"], 1)
                self.assertFalse(any(p.endswith("crawler.nsec") or p.endswith(".nsec") for p in opened))
                text = out.read_text()
                self.assertIn('"dry_run":true', text)
                self.assertNotIn("nsec1", text)
        finally:
            socket.create_connection = real_cc

    def test_publish_without_relay_does_not_touch_the_network(self):
        def boom(*a, **k):
            raise AssertionError("network")
        real_cc = socket.create_connection
        socket.create_connection = boom
        try:
            with tempfile.TemporaryDirectory() as d:
                rec = Path(d) / "records.ndjson"
                rec.write_text(json.dumps(_record("example-store.com")) + "\n")
                rc = pr.main(["--publish", "--records", str(rec), "--state", str(Path(d) / "st.json")])
                self.assertEqual(rc, 2)
        finally:
            socket.create_connection = real_cc

    def test_publish_with_relay_refuses_before_network_when_key_missing(self):
        def boom(*a, **k):
            raise AssertionError("network")
        real_cc = socket.create_connection
        socket.create_connection = boom
        old = os.environ.get("KM_CRAWLER_NSEC")
        os.environ["KM_CRAWLER_NSEC"] = "/tmp/km-no-such-crawler.nsec"
        try:
            with tempfile.TemporaryDirectory() as d:
                rec = Path(d) / "records.ndjson"
                rec.write_text(json.dumps(_record("example-store.com")) + "\n")
                rc = pr.main(["--publish", "--relay", "ws://127.0.0.1:1", "--records", str(rec), "--state", str(Path(d) / "st.json")])
                self.assertEqual(rc, 2)
        finally:
            socket.create_connection = real_cc
            if old is None:
                os.environ.pop("KM_CRAWLER_NSEC", None)
            else:
                os.environ["KM_CRAWLER_NSEC"] = old

    def test_cli_rejects_bad_relay_without_reading_records_network(self):
        rc = pr.main(["--relay", "wss://user:pw@relay.klickymart.com", "--records", "/no/such/records.ndjson"])
        self.assertEqual(rc, 2)


class DryRunPublishExclusive(unittest.TestCase):
    def test_dry_run_with_publish_fails_closed(self):
        calls = {"sign": 0, "pub": 0, "sock": 0}
        real_sign, real_pub, real_sock = pr.sign_plans, pr.publish_live, socket.socket

        def boom_sign(*a, **k):
            calls["sign"] += 1
            raise AssertionError("sign")

        def boom_pub(*a, **k):
            calls["pub"] += 1
            raise AssertionError("publish")

        def boom_sock(*a, **k):
            calls["sock"] += 1
            raise AssertionError("socket")

        pr.sign_plans = boom_sign
        pr.publish_live = boom_pub
        socket.socket = boom_sock
        try:
            rc = pr.main(["--dry-run", "--publish", "--relay", "wss://relay.klickymart.com", "--records", "/no/such/records.ndjson"])
            self.assertNotEqual(rc, 0)
            self.assertEqual(calls, {"sign": 0, "pub": 0, "sock": 0})
        finally:
            pr.sign_plans = real_sign
            pr.publish_live = real_pub
            socket.socket = real_sock


def _stub_sign(plans):
    out = []
    for p in plans:
        ev = {
            "pubkey": "11" * 32,
            "created_at": p["created_at"],
            "kind": p["kind"],
            "tags": p["tags"],
            "content": p["content"],
        }
        ev["id"] = pr.canonical_event_id(ev)
        ev["sig"] = "22" * 64
        pr.event_integrity(ev)
        out.append(ev)
    return out


GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def _recv_exact(conn, n):
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("closed")
        buf += chunk
    return buf


def _read_client_frame(conn):
    hdr = _recv_exact(conn, 2)
    opcode = hdr[0] & 0x0F
    masked = bool(hdr[1] & 0x80)
    length = hdr[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", _recv_exact(conn, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", _recv_exact(conn, 8))[0]
    mask = _recv_exact(conn, 4) if masked else b""
    payload = _recv_exact(conn, length)
    if masked:
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    return opcode, masked, payload


def _send_server_frame(conn, opcode, payload, length_mode="min"):
    header = bytearray([0x80 | opcode])
    n = len(payload)
    if length_mode == "127":
        header.append(127)
        header.extend(struct.pack("!Q", n))
    elif length_mode == "126" or n >= 126:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(n)
    conn.sendall(bytes(header) + payload)


class LoopbackRelay(threading.Thread):
    """In-process RFC 6455 server on 127.0.0.1. Does not resolve names."""

    def __init__(self, accept=True, reason=""):
        super().__init__(daemon=True)
        self.accept_event = accept
        self.reason = reason
        self.events = []
        self.handshake_ok = False
        self.saw_masked_event = False
        self.saw_pong = False
        self.error = None
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        self.sock.settimeout(5)
        self.sock.listen(1)

    def run(self):
        conn = None
        try:
            conn, _ = self.sock.accept()
            conn.settimeout(5)
            data = b""
            while b"\r\n\r\n" not in data:
                data += conn.recv(4096)
            head, _rest = data.split(b"\r\n\r\n", 1)
            lines = head.decode("iso-8859-1").split("\r\n")
            self.handshake_ok = lines[0].startswith("GET ") and any(x.lower().startswith("upgrade: websocket") for x in lines)
            key = next(x.split(":", 1)[1].strip() for x in lines if x.lower().startswith("sec-websocket-key:"))
            accept = base64.b64encode(hashlib.sha1((key + GUID).encode("ascii")).digest()).decode("ascii")
            conn.sendall((
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n"
                "\r\n"
            ).encode("ascii"))
            opcode, masked, payload = _read_client_frame(conn)
            self.saw_masked_event = opcode == 0x1 and masked
            self.events.append(json.loads(payload.decode("utf-8")))
            _send_server_frame(conn, 0x9, b"p" * 200, "126")
            pop, _masked, ppayload = _read_client_frame(conn)
            self.saw_pong = pop == 0xA and ppayload == b"p" * 200
            _send_server_frame(conn, 0x1, json.dumps(["EOSE", "x"]).encode("utf-8"), "127")
            eid = self.events[0][1]["id"]
            _send_server_frame(conn, 0x1, json.dumps(["OK", eid, self.accept_event, self.reason]).encode("utf-8"))
        except Exception as e:
            self.error = e
        finally:
            if conn is not None:
                try:
                    conn.close()
                except OSError:
                    pass
            self.sock.close()


class LiveLoopback(unittest.TestCase):
    def _publish(self, server):
        real_sign = pr.sign_plans
        real_dns = socket.getaddrinfo
        pr.sign_plans = _stub_sign
        socket.getaddrinfo = lambda *a, **k: (_ for _ in ()).throw(AssertionError("dns"))
        try:
            with tempfile.TemporaryDirectory() as d:
                rec = Path(d) / "records.ndjson"
                rec.write_text(json.dumps(_record("example-store.com")) + "\n")
                state = Path(d) / "state.json"
                rc = pr.main([
                    "--publish", "--relay", f"ws://127.0.0.1:{server.port}",
                    "--records", str(rec), "--state", str(state),
                ])
                saved = json.loads(state.read_text()) if state.exists() else None
                return rc, saved
        finally:
            pr.sign_plans = real_sign
            socket.getaddrinfo = real_dns
            server.join(3)

    def test_ok_true_handshake_event_and_checkpoint(self):
        server = LoopbackRelay(accept=True, reason="")
        server.start()
        rc, saved = self._publish(server)
        self.assertIsNone(server.error)
        self.assertTrue(server.handshake_ok)
        self.assertTrue(server.saw_masked_event)
        self.assertTrue(server.saw_pong)
        self.assertEqual(server.events[0][0], "EVENT")
        self.assertEqual(rc, 0)
        self.assertEqual(saved["published"], ["example-store.com"])
        self.assertTrue(saved["live"])
        self.assertNotIn("nsec1", json.dumps(saved))

    def test_ok_false_does_not_checkpoint(self):
        server = LoopbackRelay(accept=False, reason="reason")
        server.start()
        rc, saved = self._publish(server)
        self.assertIsNone(server.error)
        self.assertEqual(server.events[0][0], "EVENT")
        self.assertEqual(rc, 1)
        self.assertIsNone(saved)

    def test_publish_live_does_not_import_websockets(self):
        import builtins
        real = builtins.__import__

        def guard(name, *a, **k):
            if name == "websockets" or name.startswith("websockets."):
                raise AssertionError("websockets import")
            return real(name, *a, **k)

        builtins.__import__ = guard
        try:
            with self.assertRaises(RuntimeError):
                pr.publish_live(["ws://127.0.0.1:1"], [{"id": "ab" * 32}])
        finally:
            builtins.__import__ = real


if __name__ == "__main__":
    unittest.main()
