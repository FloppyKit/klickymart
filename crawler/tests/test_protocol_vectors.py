import hashlib
import json
import math
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "crawler"))
import kinds  # noqa: E402
from merchant_offers import canonical_number, canonical_offers_payload_hash  # noqa: E402

# Pure-Python stdlib BIP-340 Schnorr verifier (secp256k1; zero external deps)
_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
_G = (
    0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
    0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8,
)
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_HEX128 = re.compile(r"^[0-9a-f]{128}$")
_DOMAIN = re.compile(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def _tagged_hash(tag: str, msg: bytes) -> bytes:
    th = hashlib.sha256(tag.encode("utf-8")).digest()
    return hashlib.sha256(th + th + msg).digest()


def _point_add(p1, p2):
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


def _point_mul(p, n: int):
    r = None
    while n > 0:
        if n & 1:
            r = _point_add(r, p)
        p = _point_add(p, p)
        n >>= 1
    return r


def _lift_x(x: int):
    if x >= _P:
        return None
    y_sq = (pow(x, 3, _P) + 7) % _P
    y = pow(y_sq, (_P + 1) // 4, _P)
    if pow(y, 2, _P) != y_sq:
        return None
    return (x, y if y % 2 == 0 else _P - y)


def verify_bip340(msg32: bytes, pubkey_hex: str, sig_hex: str) -> bool:
    if not _HEX64.match(pubkey_hex) or not _HEX128.match(sig_hex) or len(msg32) != 32:
        return False
    pk = bytes.fromhex(pubkey_hex)
    sig = bytes.fromhex(sig_hex)
    P = _lift_x(int.from_bytes(pk, "big"))
    r = int.from_bytes(sig[:32], "big")
    s = int.from_bytes(sig[32:], "big")
    if P is None or r >= _P or s >= _N:
        return False
    e = int.from_bytes(_tagged_hash("BIP0340/challenge", sig[:32] + pk + msg32), "big") % _N
    R = _point_add(_point_mul(_G, s), _point_mul(P, _N - e))
    return R is not None and (R[1] % 2 == 0) and R[0] == r


def verify_nostr_event(ev: dict, expected_kind: int) -> bool:
    if not isinstance(ev, dict) or ev.get("kind") != expected_kind:
        return False
    if not isinstance(ev.get("created_at"), int) or ev["created_at"] < 1:
        return False
    if not isinstance(ev.get("tags"), list) or not isinstance(ev.get("content"), str):
        return False
    ser = json.dumps(
        [0, ev["pubkey"], ev["created_at"], ev["kind"], ev["tags"], ev["content"]],
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    digest = hashlib.sha256(ser).digest()
    if digest.hex() != ev.get("id"):
        return False
    return verify_bip340(digest, ev["pubkey"], ev["sig"])


def _tag_vals(ev: dict, name: str):
    return [t[1] for t in ev["tags"] if isinstance(t, list) and len(t) >= 2 and t[0] == name]


def _validate_31420(ev: dict, allow_legacy: bool = True) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_SITE):
        return False
    allowed_ns = (kinds.NS,) + (kinds.LEGACY_NS if allow_legacy else ())
    l_ns = [x for x in _tag_vals(ev, "L") if x in allowed_ns]
    if not l_ns:
        return False
    ns = l_ns[0]
    try:
        rec = json.loads(ev["content"])
    except Exception:
        return False
    status = rec.get("status")
    status_labels = [t[1] for t in ev["tags"] if len(t) >= 3 and t[0] == "l" and t[2] == ns and t[1].startswith("status:")]
    return status_labels == [f"status:{status}"]


def _validate_30420(ev: dict):
    if not verify_nostr_event(ev, kinds.KIND_STALL):
        return None
    ds = _tag_vals(ev, "d")
    if len(ds) != 1 or not _SLUG.match(ds[0]):
        return None
    try:
        body = json.loads(ev["content"])
    except Exception:
        return None
    if not isinstance(body, dict) or not body.get("name"):
        return None
    workers = [t[1] for t in ev["tags"] if len(t) >= 4 and t[0] == "p" and _HEX64.match(t[1]) and t[3].lower() == "worker"]
    return {"d": ds[0], "workers": workers}


def _validate_30421(ev: dict) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_OFFER):
        return False
    ds = _tag_vals(ev, "d")
    a_tags = _tag_vals(ev, "a")
    if len(ds) != 1 or not _SLUG.match(ds[0]) or len(a_tags) != 1:
        return False
    m = re.match(r"^30420:([0-9a-f]{64}):([a-z0-9][a-z0-9-]{0,63})$", a_tags[0])
    return bool(m and m.group(1) == ev["pubkey"])


def _validate_30422(ev: dict) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_ENDPOINT_BINDING):
        return False
    try:
        return isinstance(json.loads(ev["content"]), dict)
    except Exception:
        return False


def _validate_30423_manifest(manifest: dict, expected_domain: str, allowed_pubkeys: set) -> bool:
    ev = manifest.get("event")
    if not isinstance(ev, dict) or not verify_nostr_event(ev, kinds.KIND_MERCHANT_OFFERS):
        return False
    if ev["content"] != "" or ev["pubkey"] not in allowed_pubkeys:
        return False
    if _tag_vals(ev, "d") != [f"klickymart-offers:{expected_domain}"]:
        return False
    if _tag_vals(ev, "r") != [expected_domain]:
        return False
    expected_hash = canonical_offers_payload_hash({
        "schema": manifest["schema"],
        "domain": manifest["domain"],
        "updated_at": manifest["updated_at"],
        "offers": manifest["offers"],
    })
    return _tag_vals(ev, "sha256") == [expected_hash]


def _validate_420(ev: dict) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_NEED):
        return False
    a_tags = [x for x in _tag_vals(ev, "a") if x.startswith("30420:")]
    if not a_tags:
        return False
    m = re.match(r"^30420:([0-9a-f]{64}):([a-z0-9][a-z0-9-]{0,63})$", a_tags[0])
    return bool(m and m.group(1) == ev["pubkey"])


def _validate_421(ev: dict) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_FULFILL):
        return False
    return bool([x for x in _tag_vals(ev, "e") if _HEX64.match(x)] and [x for x in _tag_vals(ev, "p") if _HEX64.match(x)])


def _validate_422(ev: dict):
    if not verify_nostr_event(ev, kinds.KIND_ACCEPT):
        return None
    need = next((t[1] for t in ev["tags"] if len(t) >= 4 and t[0] == "e" and _HEX64.match(t[1]) and t[3] == "need"), None)
    ful = next((t[1] for t in ev["tags"] if len(t) >= 4 and t[0] == "e" and _HEX64.match(t[1]) and t[3] == "fulfillment"), None)
    if not need or not ful or need == ful:
        return None
    return {"id": ev["id"], "pubkey": ev["pubkey"], "need_id": need, "fulfillment_id": ful, "created_at": ev["created_at"]}


def _validate_1420(ev: dict) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_SUGGEST):
        return False
    rs = _tag_vals(ev, "r")
    return len(rs) == 1 and bool(_DOMAIN.match(rs[0]))


def _validate_30425(ev: dict) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_SCOUT_NEED):
        return False
    if kinds.NS not in _tag_vals(ev, "L"):
        return False
    if not any(isinstance(t, list) and len(t) >= 3 and t[0] == "l" and t[1] == "scout-need" and t[2] == kinds.NS for t in ev["tags"]):
        return False
    ds, rs = _tag_vals(ev, "d"), _tag_vals(ev, "r")
    return len(ds) == 1 and ds == rs and bool(_DOMAIN.fullmatch(ds[0])) and not ds[0].startswith("www.")


def _validate_1426(ev: dict, need: dict) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_SCOUT_FULFILLMENT):
        return False
    es, ps, az = _tag_vals(ev, "e"), _tag_vals(ev, "p"), _tag_vals(ev, "a")
    if es != [need["id"]] or ps != [need["pubkey"]] or len(az) != 2:
        return False
    record = next((a for a in az if a.startswith("31420:")), None)
    need_a = next((a for a in az if a.startswith("30425:")), None)
    if not record or not need_a:
        return False
    kind_s, pk, domain = record.split(":", 2)
    nkind, npk, ndomain = need_a.split(":", 2)
    return (
        kind_s == "31420" and pk == ev["pubkey"]
        and nkind == "30425" and npk == need["pubkey"] and npk == ps[0] and ndomain == domain
        and _tag_vals(ev, "d") == [domain] and _tag_vals(ev, "r") == [domain]
    )


def _validate_1423(ev: dict) -> bool:
    if not verify_nostr_event(ev, kinds.KIND_CLAIM):
        return False
    cs = _tag_vals(ev, "claim")
    return len(cs) == 1 and bool(_DOMAIN.match(cs[0]))


def _derive_task_state(need: dict, fulfillments: list, acceptances: list, allowed_workers=None):
    valid_fuls = [
        f for f in fulfillments
        if _validate_421(f)
        and _tag_vals(f, "e")[0] == need["id"]
        and _tag_vals(f, "p")[0] == need["pubkey"]
        and (allowed_workers is None or f["pubkey"] in allowed_workers)
    ]
    ful_ids = {f["id"] for f in valid_fuls}
    parsed_accs = [a for a in (_validate_422(x) for x in acceptances) if a is not None]
    owner_accs = sorted(
        [a for a in parsed_accs if a["pubkey"] == need["pubkey"] and a["need_id"] == need["id"] and a["fulfillment_id"] in ful_ids],
        key=lambda a: (a["created_at"], a["id"]),
    )
    if owner_accs:
        return "completed", owner_accs[0], valid_fuls
    if valid_fuls:
        return "submitted", None, valid_fuls
    return "open", None, valid_fuls


class ProtocolGoldenVectorsTests(unittest.TestCase):
    def setUp(self):
        self.vectors = json.loads((ROOT / "packages/protocol/vectors/golden-vectors.json").read_text(encoding="utf-8"))

    def test_python_kinds_and_namespace_match_protocol_kit(self):
        self.assertEqual(kinds.NS, self.vectors["meta"]["label_namespace"])
        self.assertEqual(kinds.NS, "klickymart")
        self.assertIn("nip-xx", kinds.LEGACY_NS)
        expected_kinds = {
            "31420": kinds.KIND_SITE,
            "420": kinds.KIND_NEED,
            "421": kinds.KIND_FULFILL,
            "422": kinds.KIND_ACCEPT,
            "1420": kinds.KIND_SUGGEST,
            "1423": kinds.KIND_CLAIM,
            "30420": kinds.KIND_STALL,
            "30421": kinds.KIND_OFFER,
            "30422": kinds.KIND_ENDPOINT_BINDING,
            "30423": kinds.KIND_MERCHANT_OFFERS,
            "30425": kinds.KIND_SCOUT_NEED,
            "1426": kinds.KIND_SCOUT_FULFILLMENT,
        }
        for k_str, k_val in expected_kinds.items():
            self.assertIn(k_str, self.vectors["kinds"])
            self.assertEqual(int(k_str), k_val)

    def test_python_rfc8785_parity_and_non_finite_rejection(self):
        parity = self.vectors["rfc8785_parity"]
        self.assertEqual(canonical_offers_payload_hash(parity["payload"]), parity["expected_sha256"])
        for bad in (math.nan, math.inf, -math.inf):
            with self.assertRaises(ValueError):
                canonical_number(bad)

    def test_all_10_kinds_valid_and_invalid_bip340_vectors(self):
        K = self.vectors["kinds"]
        merchant_keys = {self.vectors["pubkeys"]["merchant_pubkey"]}

        # 31420
        self.assertTrue(_validate_31420(K["31420"]["valid"], allow_legacy=False))
        self.assertTrue(_validate_31420(K["31420"]["legacy_nip_xx"], allow_legacy=True))
        self.assertFalse(_validate_31420(K["31420"]["legacy_nip_xx"], allow_legacy=False))
        self.assertFalse(_validate_31420(K["31420"]["invalid"]))
        self.assertFalse(_validate_31420(K["31420"]["invalid_status_mismatch"]))

        # 30420
        stall = _validate_30420(K["30420"]["valid"])
        self.assertIsNotNone(stall)
        self.assertEqual(stall["workers"], [self.vectors["pubkeys"]["kid_pubkey"]])
        self.assertIsNone(_validate_30420(K["30420"]["invalid"]))
        bad3 = _validate_30420(K["30420"]["malformed_3field_worker"])
        self.assertIsNotNone(bad3)
        self.assertEqual(bad3["workers"], [])

        # 30421 / 30422 / 30423
        self.assertTrue(_validate_30421(K["30421"]["valid"]))
        self.assertFalse(_validate_30421(K["30421"]["invalid"]))
        self.assertTrue(_validate_30422(K["30422"]["valid"]))
        self.assertFalse(_validate_30422(K["30422"]["invalid"]))
        self.assertTrue(_validate_30423_manifest(K["30423"]["valid_manifest"], "roastco.com", merchant_keys))
        self.assertFalse(_validate_30423_manifest(K["30423"]["invalid_wrong_kind_30421"], "roastco.com", merchant_keys))

        # 420 / 421 / 422 / 1420 / 1423
        self.assertTrue(_validate_420(K["420"]["valid"]))
        self.assertFalse(_validate_420(K["420"]["invalid"]))
        self.assertTrue(_validate_421(K["421"]["valid"]))
        self.assertFalse(_validate_421(K["421"]["invalid"]))
        self.assertIsNotNone(_validate_422(K["422"]["valid"]))
        self.assertIsNone(_validate_422(K["422"]["invalid"]))
        self.assertIsNone(_validate_422(K["422"]["invalid_unmarked_e"]))
        self.assertTrue(_validate_1420(K["1420"]["valid"]))
        self.assertFalse(_validate_1420(K["1420"]["invalid"]))
        self.assertTrue(_validate_1423(K["1423"]["valid"]))
        self.assertFalse(_validate_1423(K["1423"]["invalid"]))
        self.assertTrue(_validate_30425(K["30425"]["valid"]))
        self.assertFalse(_validate_30425(K["30425"]["invalid_domain"]))
        self.assertFalse(_validate_30425(K["30425"]["invalid_missing_label"]))
        self.assertFalse(verify_nostr_event(K["30425"]["invalid_bad_sig"], kinds.KIND_SCOUT_NEED))
        self.assertTrue(_validate_1426(K["1426"]["valid"], K["30425"]["valid"]))
        self.assertFalse(_validate_1426(K["1426"]["invalid_missing_e"], K["30425"]["valid"]))
        self.assertFalse(_validate_1426(K["1426"]["invalid_missing_need_a"], K["30425"]["valid"]))

    def test_10_key_sybil_stall_task_defense_in_python(self):
        S = self.vectors["stall_task_sybil"]
        stall = _validate_30420(S["stall"])
        self.assertIsNotNone(stall)
        self.assertTrue(_validate_420(S["need"]))
        self.assertTrue(_validate_421(S["worker_fulfillment"]))
        self.assertIsNotNone(_validate_422(S["owner_acceptance"]))
        self.assertIsNotNone(_validate_422(S["owner_acceptance_unmatched_fulfillment"]))

        sybil_fuls = S["sybil_fulfillments"]
        sybil_accs = S["sybil_acceptances"]
        self.assertEqual(len(sybil_fuls), 10)
        self.assertEqual(len(sybil_accs), 10)
        for f in sybil_fuls:
            self.assertTrue(_validate_421(f))
        for a in sybil_accs:
            self.assertIsNotNone(_validate_422(a))

        # Unmatched owner 422 never closes task (even without allowlist)
        st, acc, _ = _derive_task_state(S["need"], [S["worker_fulfillment"]], [S["owner_acceptance_unmatched_fulfillment"]])
        self.assertEqual(st, "submitted")
        self.assertIsNone(acc)

        # 10 Sybil 421s + 10 Sybil 422s cannot close task
        st, acc, _ = _derive_task_state(S["need"], sybil_fuls, sybil_accs)
        self.assertEqual(st, "submitted")
        self.assertIsNone(acc)

        # Worker allowlist keeps state open under Sybil attack
        allow = set(stall["workers"])
        st, acc, vfuls = _derive_task_state(S["need"], sybil_fuls, sybil_accs, allowed_workers=allow)
        self.assertEqual(st, "open")
        self.assertEqual(len(vfuls), 0)

        # Valid worker 421 + owner 422 completes task
        st, acc, vfuls = _derive_task_state(
            S["need"],
            sybil_fuls + [S["worker_fulfillment"]],
            sybil_accs + [S["owner_acceptance"]],
            allowed_workers=allow,
        )
        self.assertEqual(st, "completed")
        self.assertEqual(acc["id"], S["owner_acceptance"]["id"])
        self.assertEqual([f["id"] for f in vfuls], [S["worker_fulfillment"]["id"]])


if __name__ == "__main__":
    unittest.main()
