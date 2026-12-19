#!/usr/bin/env python3
"""Re-sign data/records.ndjson under L=klickymart, or publish already-signed events.

Default is dry-run: no sockets, no key read, no relay writes. Live signing and
publishing run only when --publish is passed together with one or more --relay
URLs. The key is read by path from $KM_CRAWLER_NSEC (default
/home/box/secrets/klickymart/crawler.nsec) and only then. It is never printed,
logged, or accepted as a CLI argument.

Signing uses coincurve (BIP-340) when that package is installed, and otherwise
nostr_sdk. The live socket path is a stdlib RFC 6455 client (no third-party
websocket package). --dry-run and unit tests need nothing beyond the stdlib
plus nostr_tags / url_redact. --dry-run and --publish cannot be combined.
"""
import argparse
import base64
import hashlib
import ipaddress
import json
import os
import re
import socket
import ssl
import struct
import sys
import threading
import time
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
PUBLISH_KINDS = {31420, 30420, 30421, 30423, 30425, 420, 421, 422, 1420, 1423, 1426}
LOCAL_WS_HOSTS = {"localhost", "127.0.0.1", "::1"}
_HOST_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
# One data message, including every continuation frame, may not exceed this.
MAX_MESSAGE_BYTES = 1 << 20
_ALLOWED_OPCODES = frozenset((0x0, 0x1, 0x2, 0x8, 0x9, 0xA))
_BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
_BECH32_GEN = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)


class RelayURLError(ValueError):
    pass


class ProtocolError(ConnectionError):
    """RFC 6455 protocol error. The websocket is failed closed."""


def _host_ok(host: str, netloc: str) -> bool:
    """RFC 1123 labels, a dotted IPv4, or a bracketed IPv6. No userinfo, no backslash."""
    if not host or "\\" in host or "@" in host:
        return False
    if ":" in host:
        if not netloc.startswith("["):
            return False
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            return False
        return True
    try:
        ipaddress.IPv4Address(host)
        return True
    except ValueError:
        pass
    if len(host) > 253:
        return False
    name = host[:-1] if host.endswith(".") else host
    if not name or ".." in name:
        return False
    return all(_HOST_LABEL.fullmatch(lab) for lab in name.split("."))


def validate_relay_url(url: str) -> str:
    """Allow wss://, and ws:// only for localhost / 127.0.0.1 / [::1].

    Rejects userinfo, backslashes, whitespace, and control characters (before any
    strip). Port must be absent or an integer in 1..65535. Host must be an RFC
    1123 name, an IPv4 address, or a bracketed IPv6 address.
    """
    if not isinstance(url, str) or not url:
        raise RelayURLError("relay URL must be printable ASCII with no spaces or control characters")
    # Checked on the raw string, before strip or urlsplit normalization.
    if any(ord(c) < 33 or ord(c) > 126 for c in url) or "\\" in url:
        raise RelayURLError("relay URL must be printable ASCII with no spaces, controls, or backslashes")
    if "@" in url:
        raise RelayURLError("relay URL must not contain credentials")
    try:
        parts = urlsplit(url)
    except ValueError as e:
        raise RelayURLError("relay URL is not a URL") from e
    if parts.username or parts.password:
        raise RelayURLError("relay URL must not contain credentials")
    scheme = parts.scheme.lower()
    if scheme not in ("ws", "wss"):
        raise RelayURLError("relay URL scheme must be wss (or ws on localhost)")
    host = parts.hostname
    if not host:
        raise RelayURLError("relay URL has no host")
    host_l = host.lower()
    try:
        port = parts.port
    except ValueError as e:
        raise RelayURLError("relay URL has an invalid port") from e
    if port is not None and not (1 <= port <= 65535):
        raise RelayURLError("relay URL port is out of range")
    if parts.netloc.endswith(":") and port is None:
        raise RelayURLError("relay URL has an invalid port")
    if not _host_ok(host_l, parts.netloc):
        raise RelayURLError("relay URL host is not a valid hostname or IP")
    if scheme == "ws" and host_l not in LOCAL_WS_HOSTS:
        raise RelayURLError("ws:// is only allowed for localhost, 127.0.0.1, or [::1]")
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


def _bech32_polymod(values) -> int:
    chk = 1
    for v in values:
        b = chk >> 25
        chk = ((chk & 0x1FFFFFF) << 5) ^ v
        for i in range(5):
            chk ^= _BECH32_GEN[i] if ((b >> i) & 1) else 0
    return chk


def _bech32_decode(text: str) -> tuple:
    """Standard bech32 (not bech32m). Used only to turn nsec1 into 32 key bytes."""
    if any(ord(c) < 33 or ord(c) > 126 for c in text):
        raise ValueError("bad bech32")
    if text.lower() != text and text.upper() != text:
        raise ValueError("bad bech32")
    text = text.lower()
    pos = text.rfind("1")
    if pos < 1 or pos + 7 > len(text):
        raise ValueError("bad bech32")
    hrp, data = text[:pos], text[pos + 1:]
    try:
        values = [_BECH32_CHARSET.index(c) for c in data]
    except ValueError as e:
        raise ValueError("bad bech32") from e
    if _bech32_polymod([ord(x) >> 5 for x in hrp] + [0] + [ord(x) & 31 for x in hrp] + values) != 1:
        raise ValueError("bad bech32 checksum")
    acc = bits = 0
    out = []
    for value in values[:-6]:
        acc = (acc << 5) | value
        bits += 5
        while bits >= 8:
            bits -= 8
            out.append((acc >> bits) & 0xFF)
    if bits >= 5 or ((acc << (8 - bits)) & 0xFF):
        raise ValueError("bad bech32 padding")
    return hrp, bytes(out)


def _secret_bytes(secret: str) -> bytes:
    text = secret.strip()
    if text.startswith("nsec1"):
        hrp, data = _bech32_decode(text)
        if hrp != "nsec" or len(data) != 32:
            raise ValueError("bad nsec")
        return data
    raw = bytes.fromhex(text)
    if len(raw) != 32:
        raise ValueError("bad key")
    return raw


def _xonly_pubkey_bytes(sk) -> bytes:
    """32-byte BIP-340 x-only pubkey. Prefer public_key_xonly; else drop the compressed prefix."""
    xonly = getattr(sk, "public_key_xonly", None)
    if xonly is not None:
        raw = xonly.format()
        if isinstance(raw, (bytes, bytearray)) and len(raw) == 32:
            return bytes(raw)
    comp = sk.public_key.format(compressed=True)
    if not isinstance(comp, (bytes, bytearray)) or len(comp) != 33 or comp[0] not in (2, 3):
        raise ValueError("coincurve x-only pubkey unavailable")
    return bytes(comp[1:])


def _sign_coincurve(plans: list, secret: str, coincurve) -> list:
    """BIP-340 via coincurve.PrivateKey.sign_schnorr. The key bytes are not logged."""
    sk = coincurve.PrivateKey(_secret_bytes(secret))
    pub = _xonly_pubkey_bytes(sk).hex()
    signed = []
    for plan in plans:
        ev = {
            "pubkey": pub,
            "created_at": int(plan["created_at"]),
            "kind": int(plan["kind"]),
            "tags": plan["tags"],
            "content": plan["content"],
        }
        ev["id"] = canonical_event_id(ev)
        ev["sig"] = sk.sign_schnorr(bytes.fromhex(ev["id"])).hex()
        event_integrity(ev)
        signed.append(ev)
    return signed


def _sign_nostr_sdk(plans: list, secret: str) -> list:
    from nostr_sdk import EventBuilder, Keys, Kind, Tag, Timestamp

    keys = Keys.parse(secret)
    signed = []
    for plan in plans:
        ev = EventBuilder(Kind(plan["kind"]), plan["content"]).tags(
            [Tag.parse(list(x)) for x in plan["tags"]]
        ).custom_created_at(Timestamp.from_secs(int(plan["created_at"]))).finalize_unsigned(keys.public_key()).sign(keys)
        obj = json.loads(ev.as_json())
        event_integrity(obj)
        signed.append(obj)
    return signed


def sign_plans(plans: list) -> list:
    """Sign with coincurve when it is installed, otherwise nostr_sdk. Never logs the key."""
    secret = read_key_material()
    try:
        try:
            import coincurve
        except ImportError:
            coincurve = None
        if coincurve is not None:
            return _sign_coincurve(plans, secret, coincurve)
        return _sign_nostr_sdk(plans, secret)
    finally:
        secret = ""


def _arm_socket(sock: socket.socket, deadline: float) -> None:
    """Apply the remaining monotonic budget. Never refresh a per-read timeout past it."""
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("websocket deadline exceeded")
    sock.settimeout(remaining)


def _connect_checked(sock: socket.socket, addr, deadline: float) -> socket.socket:
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("websocket deadline exceeded")
        sock.settimeout(remaining)
        sock.connect(addr)
        return sock
    except BaseException:
        try:
            sock.close()
        except OSError:
            pass
        raise


def _tcp_connect(host: str, port: int, deadline: float) -> socket.socket:
    """Numeric addresses skip getaddrinfo so a poisoned resolver cannot block loopback.

    ``deadline`` is a monotonic timestamp covering DNS, every connect attempt, and the
    caller-side TLS/upgrade that follows. Every provisional socket is closed if connect fails.
    """
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        if ip.version == 6:
            sock = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
            return _connect_checked(sock, (host, port, 0, 0), deadline)
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        return _connect_checked(sock, (host, port), deadline)
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("websocket deadline exceeded")
    box = {}

    def _lookup():
        try:
            box["res"] = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except BaseException as exc:
            box["err"] = exc

    worker = threading.Thread(target=_lookup, daemon=True)
    worker.start()
    worker.join(remaining)
    if worker.is_alive():
        raise TimeoutError("websocket deadline exceeded")
    if "err" in box:
        raise box["err"]
    last = None
    for fam, typ, proto, _canon, addr in box.get("res") or []:
        sock = socket.socket(fam, typ, proto)
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("websocket deadline exceeded")
            sock.settimeout(remaining)
            sock.connect(addr)
            return sock
        except TimeoutError:
            try:
                sock.close()
            except OSError:
                pass
            raise
        except OSError as e:
            last = e
            try:
                sock.close()
            except OSError:
                pass
        except BaseException:
            try:
                sock.close()
            except OSError:
                pass
            raise
    raise OSError("connect failed") if last is None else last


def _header_tokens(value: str) -> set:
    return {part.strip().lower() for part in (value or "").split(",") if part.strip()}


def _read_http_headers(sock: socket.socket, deadline: float):
    buf = b""
    while b"\r\n\r\n" not in buf:
        _arm_socket(sock, deadline)
        chunk = sock.recv(4096)
        if not chunk:
            raise ConnectionError("websocket handshake closed")
        buf += chunk
        if len(buf) > 8192:
            raise ConnectionError("websocket handshake too large")
    head, rest = buf.split(b"\r\n\r\n", 1)
    lines = head.decode("iso-8859-1").split("\r\n")
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return lines[0] if lines else "", headers, rest


def _upgrade_ok(status_line: str, headers: dict, accept: str) -> None:
    parts = status_line.split()
    if len(parts) < 2 or not parts[0].upper().startswith("HTTP/"):
        raise ConnectionError("websocket upgrade refused")
    try:
        code = int(parts[1])
    except ValueError as e:
        raise ConnectionError("websocket upgrade refused") from e
    if code != 101:
        raise ConnectionError("websocket upgrade refused")
    if "websocket" not in _header_tokens(headers.get("upgrade", "")):
        raise ConnectionError("websocket upgrade refused")
    if "upgrade" not in _header_tokens(headers.get("connection", "")):
        raise ConnectionError("websocket upgrade refused")
    if headers.get("sec-websocket-accept") != accept:
        raise ConnectionError("websocket upgrade refused")


class _WS:
    """Minimal RFC 6455 client: masked client frames, unmasked server frames, close handshake."""

    def __init__(self, sock: socket.socket, buf: bytes = b"", deadline: float | None = None):
        self.sock = sock
        self.buf = buf if isinstance(buf, (bytes, bytearray)) else b""
        self.deadline = time.monotonic() + 20 if deadline is None else deadline
        self._closed = False

    def _protocol(self, msg: str) -> None:
        try:
            if not self._closed:
                self._closed = True
                self.send(0x8, struct.pack("!H", 1002))
        except Exception:
            self._closed = True
        raise ProtocolError(msg)

    def _exact(self, n: int) -> bytes:
        if n < 0 or n > MAX_MESSAGE_BYTES + 16:
            self._protocol("websocket read too large")
        while len(self.buf) < n:
            _arm_socket(self.sock, self.deadline)
            chunk = self.sock.recv(max(4096, n - len(self.buf)))
            if not chunk:
                raise ConnectionError("websocket closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv_frame(self):
        b0, b1 = self._exact(2)
        if b0 & 0x70:
            self._protocol("RSV bits set")
        fin = bool(b0 & 0x80)
        opcode = b0 & 0x0F
        if opcode not in _ALLOWED_OPCODES:
            self._protocol("unknown opcode")
        if b1 & 0x80:
            self._protocol("masked server frame")
        marker = b1 & 0x7F
        if opcode >= 0x8 and (not fin or marker > 125):
            self._protocol("illegal control frame")
        if marker == 126:
            length = struct.unpack("!H", self._exact(2))[0]
            if length < 126:
                self._protocol("non-minimal length")
        elif marker == 127:
            length = struct.unpack("!Q", self._exact(8))[0]
            if length >= (1 << 63):
                self._protocol("64-bit length MSB set")
            if length < 65536:
                self._protocol("non-minimal length")
        else:
            length = marker
        if length > MAX_MESSAGE_BYTES:
            self._protocol("frame too large")
        if opcode >= 0x8 and length > 125:
            self._protocol("control frame too long")
        payload = self._exact(length) if length else b""
        return fin, opcode, payload

    def send(self, opcode: int, payload: bytes) -> None:
        _arm_socket(self.sock, self.deadline)
        mask = os.urandom(4)
        n = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", n))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", n))
        header.extend(mask)
        header.extend(bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
        self.sock.sendall(header)

    def close(self) -> None:
        """Best-effort masked Close, then the caller closes the TCP socket."""
        if self._closed:
            return
        self._closed = True
        try:
            self.send(0x8, struct.pack("!H", 1000))
        except Exception:
            pass

    def _reply_close(self, payload: bytes) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            reply = payload[:2] if len(payload) >= 2 else b""
            self.send(0x8, reply)
        except Exception:
            pass

    def recv_data(self):
        chunks = []
        total = 0
        opcode = None
        while True:
            if self.deadline - time.monotonic() <= 0:
                raise TimeoutError("websocket deadline exceeded")
            fin, op, payload = self.recv_frame()
            if op == 0x9:
                self.send(0xA, payload)
                continue
            if op == 0xA:
                continue
            if op == 0x8:
                if len(payload) == 1:
                    self._protocol("bad close payload")
                if len(payload) >= 2:
                    try:
                        payload[2:].decode("utf-8")
                    except UnicodeError:
                        self._protocol("bad close payload")
                self._reply_close(payload)
                raise ConnectionError("websocket closed")
            if op == 0x0:
                if opcode is None:
                    self._protocol("unexpected continuation")
            elif op in (0x1, 0x2):
                if opcode is not None:
                    self._protocol("data frame during fragmented message")
                opcode = op
                chunks = []
                total = 0
            else:
                self._protocol("unknown opcode")
            if total + len(payload) > MAX_MESSAGE_BYTES:
                self._protocol("message too large")
            total += len(payload)
            chunks.append(payload)
            if fin:
                data = b"".join(chunks)
                if opcode == 0x1:
                    try:
                        data.decode("utf-8")
                    except UnicodeError:
                        self._protocol("invalid utf-8")
                return opcode, data


def _open_ws(url: str, deadline: float):
    """RFC 6455 upgrade. Caller closes the socket. Fail-closed on a bad handshake."""
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    port = parts.port or (443 if scheme == "wss" else 80)
    path = parts.path or "/"
    if not path.startswith("/"):
        path = "/" + path
    sock = _tcp_connect(host, port, deadline)
    try:
        if scheme == "wss":
            _arm_socket(sock, deadline)
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        host_hdr = f"[{host}]" if ":" in host else host
        if not ((scheme == "ws" and port == 80) or (scheme == "wss" and port == 443)):
            host_hdr = f"{host_hdr}:{port}"
        _arm_socket(sock, deadline)
        sock.sendall((
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host_hdr}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            "\r\n"
        ).encode("ascii"))
        status, headers, rest = _read_http_headers(sock, deadline)
        want = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        _upgrade_ok(status, headers, want)
        return sock, _WS(sock, rest, deadline)
    except BaseException:
        try:
            sock.close()
        except OSError:
            pass
        raise


def _ws_publish(url: str, ev: dict, timeout: float = 20) -> bool:
    """Send one [\"EVENT\", event] and wait for [\"OK\", id, accepted, msg]."""
    deadline = time.monotonic() + timeout
    sock, ws = _open_ws(url, deadline)
    try:
        ws.send(0x1, json.dumps(["EVENT", ev], separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        eid = str(ev.get("id") or "").lower()
        while True:
            try:
                opcode, payload = ws.recv_data()
            except TimeoutError:
                return False
            if opcode != 0x1:
                continue
            try:
                msg = json.loads(payload.decode("utf-8"))
            except (UnicodeError, json.JSONDecodeError):
                continue
            if isinstance(msg, list) and msg and msg[0] == "OK" and len(msg) >= 3 and str(msg[1]).lower() == eid:
                return bool(msg[2])
    finally:
        if ws is not None:
            ws.close()
        try:
            sock.close()
        except OSError:
            pass


def fetch_events(relay_url: str, req_filter: dict, timeout_s: float = 15, max_events: int = 100) -> list:
    """Bounded REQ/EOSE read. Drops any payload that fails BIP-340 verification.

    Opens a read socket only. Does not publish. ``max_events`` is hard-capped at 100
    and each message is already limited by ``MAX_MESSAGE_BYTES``.
    """
    url = validate_relay_url(relay_url)
    if not isinstance(req_filter, dict):
        raise ValueError("req_filter must be an object")
    timeout_s = float(timeout_s)
    if not (0 < timeout_s <= 60):
        raise ValueError("timeout_s must be between 0 and 60 seconds")
    cap = int(max_events)
    if cap < 1:
        raise ValueError("max_events must be positive")
    cap = min(cap, 100)
    filt = dict(req_filter)
    authors = filt.get("authors")
    if isinstance(authors, list):
        filt["authors"] = [str(a).strip().lower() for a in authors[:200] if str(a).strip()]
    sub = "km-scout-" + os.urandom(4).hex()
    frame = json.dumps(["REQ", sub, filt], separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(frame) > 65536:
        raise ValueError("REQ filter is too large")
    import bip340  # local import: publish dry-run does not need the signer

    deadline = time.monotonic() + timeout_s
    sock, ws = _open_ws(url, deadline)
    out = []
    kinds = filt.get("kinds")
    try:
        ws.send(0x1, frame)
        while len(out) < cap:
            if deadline - time.monotonic() <= 0:
                break
            try:
                opcode, payload = ws.recv_data()
            except TimeoutError:
                break
            if opcode != 0x1:
                continue
            try:
                msg = json.loads(payload.decode("utf-8"))
            except (UnicodeError, json.JSONDecodeError):
                continue
            if not isinstance(msg, list) or not msg:
                continue
            kind = msg[0]
            if kind in ("EOSE", "CLOSED"):
                break
            if kind != "EVENT" or len(msg) < 3 or not isinstance(msg[2], dict):
                continue
            ev = msg[2]
            ok, _reason = bip340.verify_nostr_event(ev)
            if not ok:
                continue
            if isinstance(kinds, list) and int(ev.get("kind", -1)) not in {int(k) for k in kinds}:
                continue
            out.append(ev)
    finally:
        ws.close()
        try:
            sock.close()
        except OSError:
            pass
    return out


def publish_live(relays: list, events: list) -> int:
    """Open sockets and write EVENT frames. Not called in dry-run. Stdlib only."""
    n = 0
    for ev in events:
        oks = []
        for url in relays:
            try:
                oks.append(_ws_publish(url, ev))
            except Exception:
                oks.append(False)
        if not any(x is True for x in oks):
            raise RuntimeError("relay did not accept an event")
        n += 1
    return n


def _verify_presigned(events: list) -> bool:
    """Verify already-signed events with coincurve if present, else nostr_sdk. Fail closed.

    Falls back only when coincurve cannot be imported. A missing verifier or a failed
    check is not swallowed and is not retried through nostr_sdk.
    """
    try:
        import coincurve
    except ImportError:
        coincurve = None
    if coincurve is not None:
        for ev in events:
            pk = coincurve.PublicKeyXOnly(bytes.fromhex(ev["pubkey"]))
            if not pk.verify(bytes.fromhex(ev["sig"]), bytes.fromhex(ev["id"])):
                return False
        return True
    from nostr_sdk import Event
    for ev in events:
        if not Event.from_json(json.dumps(ev)).verify():
            return False
    return True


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
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--publish", action="store_true", help="sign (if needed) and publish; requires --relay")
    mode.add_argument("--dry-run", action="store_true", help="explicit no-network mode (this is already the default)")
    ap.add_argument("--limit", type=int, default=None, help="max new rows this run (resume continues the rest)")
    raw = sys.argv[1:] if argv is None else list(argv)
    try:
        args = ap.parse_args(raw)
    except SystemExit as e:
        code = e.code
        return code if isinstance(code, int) else 2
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
    # --dry-run always wins, even if a caller builds args without the mutually exclusive group.
    live = bool(args.publish) and not bool(args.dry_run) and bool(relays)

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
            if not _verify_presigned(planned):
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
