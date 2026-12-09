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
import time
import types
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
        real_key = pr.read_key_material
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
            pr.read_key_material = real_key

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


def _send_server_frame(conn, opcode, payload, fin=True):
    """Minimal RFC 6455 server frame. Control frames must already be <= 125 bytes."""
    header = bytearray([(0x80 if fin else 0x00) | opcode])
    n = len(payload)
    if opcode >= 0x8 and (not fin or n > 125):
        raise ValueError("test tried to send an illegal control frame")
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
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
        self.saw_client_close = False
        self.client_close_masked = False
        self.sent_126 = False
        self.sent_127 = False
        self.sent_fragment = False
        self.error = None
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        self.sock.settimeout(8)
        self.sock.listen(1)

    def run(self):
        conn = None
        try:
            conn, _ = self.sock.accept()
            conn.settimeout(8)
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
                "Connection: keep-alive, Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n"
                "\r\n"
            ).encode("ascii"))
            opcode, masked, payload = _read_client_frame(conn)
            self.saw_masked_event = opcode == 0x1 and masked
            self.events.append(json.loads(payload.decode("utf-8")))
            ping = b"ping-ok"
            _send_server_frame(conn, 0x9, ping)
            pop, _masked, ppayload = _read_client_frame(conn)
            self.saw_pong = pop == 0xA and ppayload == ping
            notice126 = json.dumps(["NOTICE", "n" * 180]).encode("utf-8")
            if not (126 <= len(notice126) < 65536):
                raise RuntimeError("126 notice length " + str(len(notice126)))
            _send_server_frame(conn, 0x1, notice126)
            self.sent_126 = True
            notice127 = json.dumps(["NOTICE", "B" * 70000]).encode("utf-8")
            if len(notice127) <= 65535:
                raise RuntimeError("127 notice length " + str(len(notice127)))
            _send_server_frame(conn, 0x1, notice127)
            self.sent_127 = True
            frag = json.dumps(["EOSE", "fragment-check"]).encode("utf-8")
            _send_server_frame(conn, 0x1, frag[:1], fin=False)
            _send_server_frame(conn, 0x0, frag[1:], fin=True)
            self.sent_fragment = True
            eid = self.events[0][1]["id"]
            _send_server_frame(conn, 0x1, json.dumps(["OK", eid, self.accept_event, self.reason]).encode("utf-8"))
            cop, cmasked, _cpay = _read_client_frame(conn)
            self.saw_client_close = cop == 0x8
            self.client_close_masked = cmasked
            try:
                _send_server_frame(conn, 0x8, b"\x03\xe8")
            except OSError:
                pass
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
        self.assertTrue(server.sent_126)
        self.assertTrue(server.sent_127)
        self.assertTrue(server.sent_fragment)
        self.assertTrue(server.saw_client_close)
        self.assertTrue(server.client_close_masked)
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


def _server_frame(opcode, payload, fin=True, masked=False, rsv=0, marker=None):
    header = bytearray([((0x80 if fin else 0x00) | (rsv & 0x70) | opcode)])
    n = len(payload)
    use = n if marker is None else marker
    if masked:
        mask = b"\x01\x02\x03\x04"
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        flag = 0x80
    else:
        mask = b""
        flag = 0x00
    if use < 126:
        header.append(flag | use)
    elif use < 65536:
        header.append(flag | 126)
        header.extend(struct.pack("!H", n if marker is None else n))
    else:
        header.append(flag | 127)
        header.extend(struct.pack("!Q", n if marker is None else n))
    header.extend(mask)
    return bytes(header) + payload


def _pair(deadline=None):
    left, right = socket.socketpair()
    left.settimeout(2)
    right.settimeout(2)
    ws = pr._WS(left, b"", time.monotonic() + 2 if deadline is None else deadline)
    return ws, left, right


class Rfc6455(unittest.TestCase):
    def test_accepts_minimal_126_127_fragment_and_close_reply(self):
        ws, left, right = _pair()
        try:
            text126 = b"N" * 200
            text127 = b"Q" * 70000
            right.sendall(_server_frame(0x1, text126))
            op, data = ws.recv_data()
            self.assertEqual((op, data), (0x1, text126))
            right.sendall(_server_frame(0x2, text127))
            op, data = ws.recv_data()
            self.assertEqual((op, len(data)), (0x2, 70000))
            frag = "caf\u00e9".encode("utf-8")
            right.sendall(_server_frame(0x1, frag[:2], fin=False) + _server_frame(0x0, frag[2:], fin=True))
            op, data = ws.recv_data()
            self.assertEqual(data.decode("utf-8"), "caf\u00e9")
            right.sendall(_server_frame(0x8, b"\x03\xe8"))
            with self.assertRaises(ConnectionError):
                ws.recv_data()
            cop, masked, payload = _read_client_frame(right)
            self.assertEqual(cop, 0x8)
            self.assertTrue(masked)
            self.assertEqual(payload, b"\x03\xe8")
            ws.close()
            self.assertTrue(ws._closed)
        finally:
            left.close()
            right.close()

    def test_rejects_protocol_errors(self):
        cases = {
            "masked": _server_frame(0x1, b"hi", masked=True),
            "rsv": _server_frame(0x1, b"A", rsv=0x40),
            "opcode": bytes([0x83, 0x01, 0x41]),
            "long-ping": bytes([0x89, 126]) + struct.pack("!H", 200) + (b"p" * 200),
            "frag-control": bytes([0x09, 0x01, 0x41]),
            "msb": bytes([0x82, 127]) + struct.pack("!Q", 1 << 63),
            "continuation": _server_frame(0x0, b"A"),
            "utf8": bytes([0x81, 0x01, 0xFF]),
        }
        for name, frame in cases.items():
            ws, left, right = _pair()
            try:
                right.sendall(frame)
                with self.assertRaises(pr.ProtocolError, msg=name):
                    ws.recv_data()
            finally:
                left.close()
                right.close()
        ws, left, right = _pair()
        try:
            right.sendall(_server_frame(0x1, b"A", fin=False) + _server_frame(0x1, b"B"))
            with self.assertRaises(pr.ProtocolError):
                ws.recv_data()
        finally:
            left.close()
            right.close()

    def test_fragment_aggregate_cap(self):
        old = pr.MAX_MESSAGE_BYTES
        pr.MAX_MESSAGE_BYTES = 100
        ws, left, right = _pair()
        try:
            right.sendall(_server_frame(0x1, b"A" * 60, fin=False) + _server_frame(0x0, b"B" * 60, fin=True))
            with self.assertRaises(pr.ProtocolError):
                ws.recv_data()
        finally:
            pr.MAX_MESSAGE_BYTES = old
            left.close()
            right.close()

    def test_stalled_pings_cannot_extend_deadline(self):
        ws, left, right = _pair(deadline=time.monotonic() + 0.3)
        try:
            right.sendall(_server_frame(0x9, b"stall"))
            started = time.monotonic()
            with self.assertRaises(TimeoutError):
                ws.recv_data()
            self.assertLess(time.monotonic() - started, 1.2)
        finally:
            left.close()
            right.close()

    def test_clean_close_is_masked(self):
        ws, left, right = _pair()
        try:
            ws.close()
            op, masked, payload = _read_client_frame(right)
            self.assertEqual(op, 0x8)
            self.assertTrue(masked)
            self.assertEqual(len(payload), 2)
        finally:
            left.close()
            right.close()


class HandshakeTokens(unittest.TestCase):
    def _serve(self, status="101 Switching Protocols", upgrade="websocket", connection="Upgrade", then_close=False):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.listen(1)
        box = {"event": False, "error": None}

        def run():
            conn = None
            try:
                conn, _ = sock.accept()
                conn.settimeout(2)
                data = b""
                while b"\r\n\r\n" not in data:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                lines = data.split(b"\r\n\r\n", 1)[0].decode("iso-8859-1").split("\r\n")
                key = next(x.split(":", 1)[1].strip() for x in lines if x.lower().startswith("sec-websocket-key:"))
                accept = base64.b64encode(hashlib.sha1((key + GUID).encode("ascii")).digest()).decode("ascii")
                hdrs = ["HTTP/1.1 " + status]
                if upgrade is not None:
                    hdrs.append("Upgrade: " + upgrade)
                if connection is not None:
                    hdrs.append("Connection: " + connection)
                hdrs.append("Sec-WebSocket-Accept: " + accept)
                conn.sendall(("\r\n".join(hdrs) + "\r\n\r\n").encode("ascii"))
                if then_close:
                    _read_client_frame(conn)
                    box["event"] = True
                    _send_server_frame(conn, 0x8, b"\x03\xe8")
            except Exception as e:
                box["error"] = e
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except OSError:
                        pass
                sock.close()

        threading.Thread(target=run, daemon=True).start()
        return port, box

    def test_missing_upgrade_or_connection_token_rejected(self):
        for kwargs in (
            {"upgrade": None},
            {"connection": None},
            {"connection": "keep-alive"},
            {"upgrade": "not-websocket"},
            {"status": "200 OK"},
            {"status": "1010 Weird"},
        ):
            port, box = self._serve(**kwargs)
            with self.assertRaises(ConnectionError, msg=repr(kwargs)):
                pr._ws_publish(f"ws://127.0.0.1:{port}", {"id": "ab" * 32}, timeout=2)
            self.assertFalse(box["event"])

    def test_connection_token_list_is_accepted(self):
        port, box = self._serve(connection="keep-alive, Upgrade", then_close=True)
        with self.assertRaises(ConnectionError):
            pr._ws_publish(f"ws://127.0.0.1:{port}", {"id": "ab" * 32}, timeout=2)
        self.assertTrue(box["event"])
        self.assertIsNone(box["error"])


class NumericSocketCleanup(unittest.TestCase):
    def test_connect_failure_closes_ipv4_and_ipv6_sockets(self):
        closed = []
        addrs = []
        real_socket = socket.socket
        real_dns = socket.getaddrinfo

        class Tracking(real_socket):
            def connect(self, addr):
                addrs.append(addr)
                raise OSError("connect failed")

            def close(self):
                closed.append(self)
                return super().close()

        socket.socket = Tracking
        socket.getaddrinfo = lambda *a, **k: (_ for _ in ()).throw(AssertionError("dns"))
        try:
            with self.assertRaises(OSError):
                pr._tcp_connect("127.0.0.1", 9, time.monotonic() + 2)
            self.assertTrue(closed)
            self.assertEqual(addrs[-1][0], "127.0.0.1")
            closed.clear()
            with self.assertRaises(OSError):
                pr._tcp_connect("::1", 9, time.monotonic() + 2)
            self.assertTrue(closed)
            self.assertEqual(addrs[-1][0], "::1")
            closed.clear()
            addrs.clear()
            with self.assertRaises(TimeoutError):
                pr._tcp_connect("127.0.0.1", 9, time.monotonic() - 1)
            self.assertTrue(closed)
            self.assertFalse(addrs)
        finally:
            socket.socket = real_socket
            socket.getaddrinfo = real_dns


class _Missing:
    pass


_MISSING = _Missing()


def _swap_module(name, module):
    saved = sys.modules.get(name, _MISSING)
    if module is _MISSING:
        sys.modules.pop(name, None)
    else:
        sys.modules[name] = module
    return saved


def _restore_module(name, saved):
    if saved is _MISSING:
        sys.modules.pop(name, None)
    else:
        sys.modules[name] = saved


class CoincurveVerify(unittest.TestCase):
    def test_publickeyxonly_even_and_odd_parity(self):
        even_x = bytes(range(32))
        odd_x = bytes(range(32, 64))
        even_sig = b"\x11" * 64
        odd_sig = b"\x22" * 64
        even_id = b"\x33" * 32
        odd_id = b"\x44" * 32
        seen = []

        class PublicKeyXOnly:
            def __init__(self, data):
                if not isinstance(data, (bytes, bytearray)) or len(data) != 32:
                    raise ValueError("x-only key must be 32 bytes")
                self.data = bytes(data)
                seen.append(self.data)

            def verify(self, sig, msg):
                if not isinstance(sig, (bytes, bytearray)) or len(sig) != 64:
                    return False
                if not isinstance(msg, (bytes, bytearray)) or len(msg) != 32:
                    return False
                return (self.data, bytes(sig), bytes(msg)) in (
                    (even_x, even_sig, even_id),
                    (odd_x, odd_sig, odd_id),
                )

        class PublicKey:
            def verify_schnorr(self, *a, **k):
                raise AssertionError("verify_schnorr must not be used")

        mod = types.ModuleType("coincurve")
        mod.PublicKeyXOnly = PublicKeyXOnly
        mod.PublicKey = PublicKey
        saved_cc = _swap_module("coincurve", mod)
        saved_sdk = _swap_module("nostr_sdk", None)
        try:
            evs = [
                {"pubkey": even_x.hex(), "sig": even_sig.hex(), "id": even_id.hex()},
                {"pubkey": odd_x.hex(), "sig": odd_sig.hex(), "id": odd_id.hex()},
            ]
            self.assertTrue(pr._verify_presigned(evs))
            self.assertEqual(seen, [even_x, odd_x])
            bad = [dict(evs[0], sig="00" * 64)]
            self.assertFalse(pr._verify_presigned(bad))
        finally:
            _restore_module("coincurve", saved_cc)
            _restore_module("nostr_sdk", saved_sdk)

    def test_attributeerror_does_not_fall_back_to_sdk(self):
        class PublicKeyXOnly:
            def __init__(self, data):
                self.data = data

            def verify(self, sig, msg):
                raise AttributeError("verifier missing")

        mod = types.ModuleType("coincurve")
        mod.PublicKeyXOnly = PublicKeyXOnly
        sdk = types.ModuleType("nostr_sdk")

        class Event:
            @staticmethod
            def from_json(raw):
                raise AssertionError("sdk fallback")

        sdk.Event = Event
        saved_cc = _swap_module("coincurve", mod)
        saved_sdk = _swap_module("nostr_sdk", sdk)
        try:
            with self.assertRaises(AttributeError):
                pr._verify_presigned([{"pubkey": "aa" * 32, "sig": "bb" * 64, "id": "cc" * 32}])
        finally:
            _restore_module("coincurve", saved_cc)
            _restore_module("nostr_sdk", saved_sdk)

    def test_sdk_fallback_only_on_import_error(self):
        sdk = types.ModuleType("nostr_sdk")
        seen = []

        class Event:
            def __init__(self, raw):
                self.raw = json.loads(raw)

            @classmethod
            def from_json(cls, raw):
                return cls(raw)

            def verify(self):
                seen.append(self.raw["sig"])
                return self.raw["sig"].startswith("aa")

        sdk.Event = Event
        saved_cc = _swap_module("coincurve", None)
        saved_sdk = _swap_module("nostr_sdk", sdk)
        try:
            good = {"pubkey": "ab" * 32, "sig": "aa" * 64, "id": "cd" * 32}
            bad = {"pubkey": "ab" * 32, "sig": "bb" * 64, "id": "cd" * 32}
            self.assertTrue(pr._verify_presigned([good]))
            self.assertFalse(pr._verify_presigned([bad]))
            self.assertEqual(seen, [good["sig"], bad["sig"]])
        finally:
            _restore_module("coincurve", saved_cc)
            _restore_module("nostr_sdk", saved_sdk)

        saved_cc = _swap_module("coincurve", None)
        saved_sdk = _swap_module("nostr_sdk", None)
        try:
            with self.assertRaises(ImportError):
                pr._verify_presigned([{"pubkey": "aa" * 32, "sig": "bb" * 64, "id": "cc" * 32}])
        finally:
            _restore_module("coincurve", saved_cc)
            _restore_module("nostr_sdk", saved_sdk)

    def test_sign_uses_xonly_and_falls_back_only_on_import_error(self):
        calls = []

        class XOnly:
            def __init__(self, raw):
                self.raw = raw

            def format(self):
                return self.raw

        class Signer:
            def __init__(self, sk):
                calls.append(("sk", bytes(sk)))
                self.sk = bytes(sk)
                parity = 3 if self.sk[-1] % 2 else 2
                self._x = hashlib.sha256(b"x" + self.sk).digest()
                self.public_key_xonly = XOnly(self._x)
                self._comp = bytes([parity]) + self._x

            @property
            def public_key(self):
                raise AssertionError("compressed fallback not used when xonly exists")

            def sign_schnorr(self, msg):
                calls.append(("sig", bytes(msg)))
                return hashlib.sha256(b"s" + self.sk + msg).digest() + hashlib.sha256(b"t" + self.sk + msg).digest()

        mod = types.ModuleType("coincurve")
        mod.PrivateKey = Signer
        saved_cc = _swap_module("coincurve", mod)
        saved_sdk = _swap_module("nostr_sdk", None)
        old = os.environ.get("KM_CRAWLER_NSEC")
        try:
            with tempfile.TemporaryDirectory() as d:
                key = Path(d) / "crawler.nsec"
                key.write_text("03" + "11" * 31)
                os.environ["KM_CRAWLER_NSEC"] = str(key)
                signed = pr.sign_plans([pr.plan_record(_record("example-store.com"))])
            self.assertEqual(len(signed), 1)
            self.assertEqual(signed[0]["pubkey"], hashlib.sha256(b"x" + bytes.fromhex("03" + "11" * 31)).hexdigest())
            self.assertEqual(calls[0][0], "sk")
            self.assertEqual(calls[1][0], "sig")
            self.assertEqual(len(calls[1][1]), 32)
            pr.event_integrity(signed[0])
        finally:
            _restore_module("coincurve", saved_cc)
            _restore_module("nostr_sdk", saved_sdk)
            if old is None:
                os.environ.pop("KM_CRAWLER_NSEC", None)
            else:
                os.environ["KM_CRAWLER_NSEC"] = old

        class OddKey:
            def __init__(self, sk):
                self.sk = bytes(sk)
                self.x = hashlib.sha256(b"odd" + self.sk).digest()

            @property
            def public_key(self):
                return self

            def format(self, compressed=False):
                self_check = compressed
                return b"\x03" + self.x if self_check else b"\x04" + self.x + self.x

            def sign_schnorr(self, msg):
                return b"\x44" * 64

        mod2 = types.ModuleType("coincurve")
        mod2.PrivateKey = OddKey
        saved_cc = _swap_module("coincurve", mod2)
        old = os.environ.get("KM_CRAWLER_NSEC")
        try:
            with tempfile.TemporaryDirectory() as d:
                key = Path(d) / "crawler.nsec"
                key.write_text("11" * 32)
                os.environ["KM_CRAWLER_NSEC"] = str(key)
                signed = pr.sign_plans([pr.plan_record(_record("example-store.com"))])
            self.assertEqual(signed[0]["pubkey"], hashlib.sha256(b"odd" + bytes.fromhex("11" * 32)).hexdigest())
            self.assertTrue(signed[0]["pubkey"])
            self.assertNotEqual(signed[0]["pubkey"][:2], "03")
        finally:
            _restore_module("coincurve", saved_cc)
            if old is None:
                os.environ.pop("KM_CRAWLER_NSEC", None)
            else:
                os.environ["KM_CRAWLER_NSEC"] = old

    def test_sign_attributeerror_does_not_fall_back(self):
        class Boom:
            def __init__(self, sk):
                pass

            def sign_schnorr(self, msg):
                raise AttributeError("no schnorr")

            @property
            def public_key_xonly(self):
                return self

            def format(self):
                return b"\x05" * 32

        mod = types.ModuleType("coincurve")
        mod.PrivateKey = Boom
        sdk = types.ModuleType("nostr_sdk")

        class Keys:
            @staticmethod
            def parse(secret):
                raise AssertionError("sdk sign fallback")

        sdk.Keys = Keys
        saved_cc = _swap_module("coincurve", mod)
        saved_sdk = _swap_module("nostr_sdk", sdk)
        old = os.environ.get("KM_CRAWLER_NSEC")
        try:
            with tempfile.TemporaryDirectory() as d:
                key = Path(d) / "crawler.nsec"
                key.write_text("22" * 32)
                os.environ["KM_CRAWLER_NSEC"] = str(key)
                with self.assertRaises(AttributeError):
                    pr.sign_plans([pr.plan_record(_record("example-store.com"))])
        finally:
            _restore_module("coincurve", saved_cc)
            _restore_module("nostr_sdk", saved_sdk)
            if old is None:
                os.environ.pop("KM_CRAWLER_NSEC", None)
            else:
                os.environ["KM_CRAWLER_NSEC"] = old

    def test_sign_falls_back_to_sdk_on_import_error(self):
        sdk = types.ModuleType("nostr_sdk")

        class Keys:
            @staticmethod
            def parse(secret):
                return Keys()

            def public_key(self):
                return "pk"

        class Kind:
            def __init__(self, k):
                self.k = int(k)

        class Tag:
            @staticmethod
            def parse(x):
                return list(x)

        class Timestamp:
            @staticmethod
            def from_secs(s):
                return int(s)

        class _Built:
            def __init__(self, kind, content):
                self.kind = int(kind)
                self.content = content
                self.tag_rows = []
                self.created_at = 0

            def tags(self, tags):
                self.tag_rows = tags
                return self

            def custom_created_at(self, ts):
                self.created_at = int(ts)
                return self

            def finalize_unsigned(self, pk):
                return self

            def sign(self, keys):
                return self

            def as_json(self):
                ev = {
                    "pubkey": "ee" * 32,
                    "created_at": self.created_at,
                    "kind": self.kind,
                    "tags": self.tag_rows,
                    "content": self.content,
                }
                ev["id"] = pr.canonical_event_id(ev)
                ev["sig"] = "ff" * 64
                return json.dumps(ev)

        class EventBuilder:
            def __init__(self, kind, content):
                self.b = _Built(kind.k, content)

            def tags(self, tags):
                return self.b.tags(tags)

        sdk.Keys = Keys
        sdk.Kind = Kind
        sdk.Tag = Tag
        sdk.Timestamp = Timestamp
        sdk.EventBuilder = EventBuilder
        saved_cc = _swap_module("coincurve", None)
        saved_sdk = _swap_module("nostr_sdk", sdk)
        old = os.environ.get("KM_CRAWLER_NSEC")
        try:
            with tempfile.TemporaryDirectory() as d:
                key = Path(d) / "crawler.nsec"
                key.write_text("33" * 32)
                os.environ["KM_CRAWLER_NSEC"] = str(key)
                signed = pr.sign_plans([pr.plan_record(_record("example-store.com"))])
            self.assertEqual(signed[0]["pubkey"], "ee" * 32)
            pr.event_integrity(signed[0])
        finally:
            _restore_module("coincurve", saved_cc)
            _restore_module("nostr_sdk", saved_sdk)
            if old is None:
                os.environ.pop("KM_CRAWLER_NSEC", None)
            else:
                os.environ["KM_CRAWLER_NSEC"] = old


if __name__ == "__main__":
    unittest.main()
