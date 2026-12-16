"""BIP-340 Schnorr signing/verification and NIP-19 bech32 helpers for klicky-crawl.

Uses coincurve (libsecp256k1) when installed, with a pure-Python stdlib BIP-340
fallback so outside operators can run keygen, sign, verify, and publish with
zero native build dependencies. Never logs or prints secret key material.
"""
from __future__ import annotations

import hashlib
import json
import secrets
import time
from typing import Any

# secp256k1 domain parameters (public curve constants, not secrets)
_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798
_GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8
_G = (_GX, _GY)

_BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
_BECH32_GEN = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)

try:
    import coincurve as _coincurve  # type: ignore
except ImportError:
    _coincurve = None


def _bech32_polymod(values: list[int]) -> int:
    chk = 1
    for v in values:
        b = chk >> 25
        chk = ((chk & 0x1FFFFFF) << 5) ^ v
        for i in range(5):
            chk ^= _BECH32_GEN[i] if ((b >> i) & 1) else 0
    return chk


def _bech32_hrp_expand(hrp: str) -> list[int]:
    return [ord(x) >> 5 for x in hrp] + [0] + [ord(x) & 31 for x in hrp]


def _convert_bits(data: bytes | list[int], from_bits: int, to_bits: int, pad: bool) -> list[int]:
    acc = 0
    bits = 0
    ret: list[int] = []
    maxv = (1 << to_bits) - 1
    for value in data:
        if value < 0 or (value >> from_bits):
            raise ValueError("invalid bech32 value")
        acc = (acc << from_bits) | value
        bits += from_bits
        while bits >= to_bits:
            bits -= to_bits
            ret.append((acc >> bits) & maxv)
    if pad:
        if bits:
            ret.append((acc << (to_bits - bits)) & maxv)
    elif bits >= from_bits or ((acc << (to_bits - bits)) & maxv):
        raise ValueError("invalid bech32 padding")
    return ret


def bech32_encode(hrp: str, raw: bytes) -> str:
    data = _convert_bits(raw, 8, 5, pad=True)
    polymod = _bech32_polymod(_bech32_hrp_expand(hrp) + data + [0, 0, 0, 0, 0, 0]) ^ 1
    checksum = [(polymod >> 5 * (5 - i)) & 31 for i in range(6)]
    return hrp + "1" + "".join(_BECH32_CHARSET[d] for d in (data + checksum))


def bech32_decode(text: str) -> tuple[str, bytes]:
    if any(ord(c) < 33 or ord(c) > 126 for c in text):
        raise ValueError("bad bech32")
    if text.lower() != text and text.upper() != text:
        raise ValueError("bad bech32")
    text = text.lower()
    pos = text.rfind("1")
    if pos < 1 or pos + 7 > len(text):
        raise ValueError("bad bech32")
    hrp, data_part = text[:pos], text[pos + 1:]
    try:
        values = [_BECH32_CHARSET.index(c) for c in data_part]
    except ValueError as e:
        raise ValueError("bad bech32") from e
    if _bech32_polymod(_bech32_hrp_expand(hrp) + values) != 1:
        raise ValueError("bad bech32 checksum")
    return hrp, bytes(_convert_bits(values[:-6], 5, 8, pad=False))


def encode_nsec(seckey: bytes) -> str:
    if len(seckey) != 32:
        raise ValueError("secret key must be 32 bytes")
    return bech32_encode("nsec", seckey)


def encode_npub(pubkey: bytes) -> str:
    if len(pubkey) != 32:
        raise ValueError("public key must be 32 bytes")
    return bech32_encode("npub", pubkey)


def parse_secret_bytes(raw: str) -> bytes:
    """Decode nsec1... or 64-hex into 32 scalar bytes. Never logs input."""
    text = raw.strip()
    if text.lower().startswith("nsec1"):
        hrp, data = bech32_decode(text)
        if hrp != "nsec" or len(data) != 32:
            raise ValueError("invalid nsec")
        sk = data
    else:
        if len(text) != 64:
            raise ValueError("invalid secret key")
        sk = bytes.fromhex(text)
    d = int.from_bytes(sk, "big")
    if not (1 <= d < _N):
        raise ValueError("secret scalar out of range")
    return sk


def parse_pubkey_hex(raw: str) -> str:
    """Parse 64-hex or npub1... into canonical lowercase 64-hex."""
    text = raw.strip()
    if text.lower().startswith("npub1"):
        hrp, data = bech32_decode(text)
        if hrp != "npub" or len(data) != 32:
            raise ValueError("invalid npub")
        return data.hex()
    low = text.lower()
    if len(low) != 64:
        raise ValueError("invalid pubkey hex")
    bytes.fromhex(low)
    return low


def generate_secret_bytes() -> bytes:
    while True:
        cand = secrets.token_bytes(32)
        if 1 <= int.from_bytes(cand, "big") < _N:
            return cand


# --- Pure-Python BIP-340 secp256k1 primitives ---

def _tagged_hash(tag: str, msg: bytes) -> bytes:
    th = hashlib.sha256(tag.encode("ascii")).digest()
    return hashlib.sha256(th + th + msg).digest()


def _point_add(p1: tuple[int, int] | None, p2: tuple[int, int] | None) -> tuple[int, int] | None:
    if p1 is None:
        return p2
    if p2 is None:
        return p1
    x1, y1 = p1
    x2, y2 = p2
    if x1 == x2 and y1 != y2:
        return None
    if x1 == x2:
        lam = (3 * x1 * x1 * pow(2 * y1, _P - 2, _P)) % _P
    else:
        lam = ((y2 - y1) * pow(x2 - x1, _P - 2, _P)) % _P
    x3 = (lam * lam - x1 - x2) % _P
    y3 = (lam * (x1 - x3) - y1) % _P
    return (x3, y3)


def _point_mul(k: int, p: tuple[int, int] | None) -> tuple[int, int] | None:
    r: tuple[int, int] | None = None
    addend = p
    k = k % _N
    while k:
        if k & 1:
            r = _point_add(r, addend)
        addend = _point_add(addend, addend)
        k >>= 1
    return r


def _lift_x(x_bytes: bytes) -> tuple[int, int] | None:
    x = int.from_bytes(x_bytes, "big")
    if x >= _P:
        return None
    y_sq = (pow(x, 3, _P) + 7) % _P
    y = pow(y_sq, (_P + 1) // 4, _P)
    if pow(y, 2, _P) != y_sq:
        return None
    return (x, y if (y & 1) == 0 else _P - y)


def _xor_bytes(a: bytes, b: bytes) -> bytes:
    return bytes(x ^ y for x, y in zip(a, b))


def xonly_pubkey(seckey: bytes) -> bytes:
    if len(seckey) != 32:
        raise ValueError("secret key must be 32 bytes")
    if _coincurve is not None:
        sk = _coincurve.PrivateKey(seckey)
        xonly = getattr(sk, "public_key_xonly", None)
        if xonly is not None:
            raw = xonly.format()
            if isinstance(raw, (bytes, bytearray)) and len(raw) == 32:
                return bytes(raw)
        comp = sk.public_key.format(compressed=True)
        return bytes(comp[1:])
    d0 = int.from_bytes(seckey, "big")
    if not (1 <= d0 < _N):
        raise ValueError("secret scalar out of range")
    pt = _point_mul(d0, _G)
    assert pt is not None
    return pt[0].to_bytes(32, "big")


def schnorr_sign(msg32: bytes, seckey: bytes, aux_rand: bytes | None = None) -> bytes:
    if len(msg32) != 32 or len(seckey) != 32:
        raise ValueError("msg and seckey must be 32 bytes")
    if _coincurve is not None and aux_rand is None:
        sk = _coincurve.PrivateKey(seckey)
        return bytes(sk.sign_schnorr(msg32))
    d0 = int.from_bytes(seckey, "big")
    if not (1 <= d0 < _N):
        raise ValueError("secret scalar out of range")
    pt = _point_mul(d0, _G)
    assert pt is not None
    d = d0 if (pt[1] & 1) == 0 else _N - d0
    px = pt[0].to_bytes(32, "big")
    aux = aux_rand if aux_rand is not None else secrets.token_bytes(32)
    if len(aux) != 32:
        raise ValueError("aux_rand must be 32 bytes")
    t = _xor_bytes(d.to_bytes(32, "big"), _tagged_hash("BIP0340/aux", aux))
    k0 = int.from_bytes(_tagged_hash("BIP0340/nonce", t + px + msg32), "big") % _N
    if k0 == 0:
        raise ValueError("zero nonce")
    r_pt = _point_mul(k0, _G)
    assert r_pt is not None
    k = k0 if (r_pt[1] & 1) == 0 else _N - k0
    rx = r_pt[0].to_bytes(32, "big")
    e = int.from_bytes(_tagged_hash("BIP0340/challenge", rx + px + msg32), "big") % _N
    s = (k + e * d) % _N
    return rx + s.to_bytes(32, "big")


def schnorr_verify(msg32: bytes, pubkey32: bytes, sig64: bytes) -> bool:
    if len(msg32) != 32 or len(pubkey32) != 32 or len(sig64) != 64:
        return False
    if _coincurve is not None:
        try:
            pk = _coincurve.PublicKeyXOnly(pubkey32)
            return bool(pk.verify(sig64, msg32))
        except Exception:
            return False
    pt = _lift_x(pubkey32)
    if pt is None:
        return False
    r = int.from_bytes(sig64[:32], "big")
    s = int.from_bytes(sig64[32:], "big")
    if r >= _P or s >= _N:
        return False
    e = int.from_bytes(_tagged_hash("BIP0340/challenge", sig64[:32] + pubkey32 + msg32), "big") % _N
    r_pt = _point_add(_point_mul(s, _G), _point_mul((_N - e) % _N, pt))
    if r_pt is None or (r_pt[1] & 1) != 0 or r_pt[0] != r:
        return False
    return True


def canonical_event_id(ev: dict[str, Any]) -> str:
    payload = [
        0,
        str(ev["pubkey"]).lower(),
        int(ev["created_at"]),
        int(ev["kind"]),
        ev["tags"],
        ev["content"],
    ]
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def sign_nostr_event(
    seckey: bytes,
    kind: int,
    tags: list[list[str]],
    content: str,
    created_at: int | None = None,
) -> dict[str, Any]:
    pub_hex = xonly_pubkey(seckey).hex()
    ts = int(time.time()) if created_at is None else int(created_at)
    ev: dict[str, Any] = {
        "pubkey": pub_hex,
        "created_at": ts,
        "kind": int(kind),
        "tags": tags,
        "content": content,
    }
    ev_id = canonical_event_id(ev)
    sig = schnorr_sign(bytes.fromhex(ev_id), seckey).hex()
    ev["id"] = ev_id
    ev["sig"] = sig
    return ev


def verify_nostr_event(ev: Any, expected_kind: int | None = None) -> tuple[bool, str]:
    if not isinstance(ev, dict):
        return False, "not_an_object"
    for field in ("id", "pubkey", "created_at", "kind", "tags", "content", "sig"):
        if field not in ev:
            return False, f"missing_{field}"
    if not isinstance(ev["id"], str) or len(ev["id"]) != 64:
        return False, "bad_id"
    if not isinstance(ev["pubkey"], str) or len(ev["pubkey"]) != 64:
        return False, "bad_pubkey"
    if not isinstance(ev["sig"], str) or len(ev["sig"]) != 128:
        return False, "bad_sig_len"
    if isinstance(ev["created_at"], bool) or not isinstance(ev["created_at"], int):
        return False, "bad_created_at"
    if isinstance(ev["kind"], bool) or not isinstance(ev["kind"], int):
        return False, "bad_kind"
    if expected_kind is not None and ev["kind"] != expected_kind:
        return False, f"wrong_kind:{ev["kind"]}"
    if not isinstance(ev["content"], str):
        return False, "bad_content"
    if not isinstance(ev["tags"], list) or not all(
        isinstance(t, list) and all(isinstance(x, str) for x in t) for t in ev["tags"]
    ):
        return False, "bad_tags"
    try:
        id_bytes = bytes.fromhex(ev["id"])
        pk_bytes = bytes.fromhex(ev["pubkey"])
        sig_bytes = bytes.fromhex(ev["sig"])
    except ValueError:
        return False, "bad_hex"
    if ev["id"] != ev["id"].lower() or ev["pubkey"] != ev["pubkey"].lower() or ev["sig"] != ev["sig"].lower():
        return False, "non_lowercase_hex"
    if canonical_event_id(ev) != ev["id"]:
        return False, "id_mismatch"
    if not schnorr_verify(id_bytes, pk_bytes, sig_bytes):
        return False, "bad_sig"
    return True, "ok"
