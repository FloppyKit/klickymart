import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "crawler"))
import kinds  # noqa: E402
from merchant_offers import canonical_offers_payload_hash  # noqa: E402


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
        }
        for k_str, k_val in expected_kinds.items():
            self.assertIn(k_str, self.vectors["kinds"])
            self.assertEqual(int(k_str), k_val)

    def test_python_canonical_hash_matches_golden_rfc8785_vector(self):
        parity = self.vectors["rfc8785_parity"]
        self.assertEqual(canonical_offers_payload_hash(parity["payload"]), parity["expected_sha256"])

    def test_merchant_manifest_golden_vector_uses_kind_30423(self):
        valid_ev = self.vectors["kinds"]["30423"]["valid_manifest"]["event"]
        self.assertEqual(valid_ev["kind"], kinds.KIND_MERCHANT_OFFERS)
        self.assertEqual(valid_ev["kind"], 30423)


if __name__ == "__main__":
    unittest.main()
