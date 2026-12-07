import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from merchant_offers import (  # noqa: E402
    MAX_MANIFEST_BYTES,
    MERCHANT_OFFERS_PATH,
    MERCHANT_OFFERS_SCHEMA,
    canonical_offers_payload_hash,
    fetch_merchant_offers_manifest,
    run_batch,
)
from offers import load_state  # noqa: E402


class _FakeResp:
    def __init__(self, body_bytes, status=200, headers=None):
        self._buf = io.BytesIO(body_bytes)
        self.status = status
        self.headers = headers or {}

    def read(self, n=-1):
        return self._buf.read(n)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _ScriptedOpener:
    def __init__(self, responses):
        self._responses = list(responses)
        self.requests = []

    def open(self, req, timeout=20):
        self.requests.append({
            "url": req.full_url,
            "method": req.get_method(),
            "headers": dict(req.header_items()),
            "body": req.data.decode("utf-8") if req.data else None,
        })
        if not self._responses:
            raise AssertionError(f"unexpected request to {req.full_url}")
        nxt = self._responses.pop(0)
        if isinstance(nxt, Exception):
            raise nxt
        return nxt


def _manifest(domain="roastco.com", price=15):
    return {
        "schema": MERCHANT_OFFERS_SCHEMA,
        "domain": domain,
        "updated_at": "2026-12-06T00:00:00Z",
        "offers": [
            {
                "name": "House Espresso",
                "price": price,
                "currency": "USD",
                "url": f"https://{domain}/p/espresso",
            }
        ],
        "event": {"id": "0" * 64, "pubkey": "1" * 64, "created_at": 1796515200, "kind": 30423, "tags": [], "content": "", "sig": "2" * 128},
    }


class MerchantOffersFetcherTests(unittest.TestCase):
    def test_canonical_hash_matches_worker_vector_across_rfc8785_numbers(self):
        # Must match site/worker/test/merchant-offers.test.ts pinned RFC 8785 SHA-256 across all tricky IEEE-754 floats.
        offers = [
            {"name": "Whole", "price": 15, "currency": "USD", "url": "https://roastco.com/p/1"},
            {"name": "Half", "price": 15.5, "currency": "USD", "url": "https://roastco.com/p/2"},
            {"name": "HalfEvenTrap", "price": 2.675, "currency": "USD", "url": "https://roastco.com/p/3"},
            {"name": "HalfOddTrap", "price": 2.685, "currency": "USD", "url": "https://roastco.com/p/4"},
            {"name": "Penny", "price": 0.01, "currency": "USD", "url": "https://roastco.com/p/5"},
            {"name": "Micro5", "price": 1e-5, "currency": "USD", "url": "https://roastco.com/p/6"},
            {"name": "Micro7", "price": 1e-7, "currency": "USD", "url": "https://roastco.com/p/7"},
            {"name": "Large", "price": 1234.56, "currency": "USD", "url": "https://roastco.com/p/8"},
        ]
        m_int = {"schema": MERCHANT_OFFERS_SCHEMA, "domain": "roastco.com", "updated_at": "2026-12-06T00:00:00Z", "offers": offers}
        offers_float_whole = [dict(o, price=15.0) if o["name"] == "Whole" else o for o in offers]
        m_flt = {"schema": MERCHANT_OFFERS_SCHEMA, "domain": "roastco.com", "updated_at": "2026-12-06T00:00:00Z", "offers": offers_float_whole}
        expected = "119b26699a80d30abf8064a9865a56ba64d155ba53d00f8a6e0d7426c027f912"  # secret-scan: allow (test vector sha256)
        self.assertEqual(canonical_offers_payload_hash(m_int), expected)
        self.assertEqual(canonical_offers_payload_hash(m_flt), expected)

        # RFC 8785 section 3.2.3 UTF-16 code-unit key order: U+1F600 (surrogate pair 0xD83D 0xDE00) sorts BEFORE U+E000
        m_utf16 = {
            "schema": MERCHANT_OFFERS_SCHEMA,
            "domain": "roastco.com",
            "updated_at": "2026-12-06T00:00:00Z",
            "offers": [
                {"name": "UnicodeKeyOrder", "price": 2.675, "currency": "USD", "url": "https://roastco.com/p/u", "": "pua", "😀": "emoji"}
            ],
        }
        expected_utf16 = "a2d39468f0c6c5b889a7c0c826face54f8004ad2b391b2e62462bffb242061d7"  # secret-scan: allow (test vector sha256)
        self.assertEqual(canonical_offers_payload_hash(m_utf16), expected_utf16)

    def test_default_robots_fetch_etag_last_modified_304_durable_404_410_and_worker_sync(self):
        m = _manifest("roastco.com", 18.5)
        raw = json.dumps(m).encode("utf-8")
        robots_allow = b"User-agent: *\nAllow: /\n"
        url = f"https://roastco.com{MERCHANT_OFFERS_PATH}"
        lm = "Sat, 06 Dec 2026 00:00:00 GMT"

        with tempfile.TemporaryDirectory() as td:
            sp = os.path.join(td, "merchant-offers-state.json")

            # 1. Initial 200 fetch -> saves state + syncs action=put to Worker
            op1 = _ScriptedOpener([
                _FakeResp(robots_allow, 200),
                _FakeResp(raw, 200, {"ETag": '"v1"', "Last-Modified": lm}),
            ])
            sync1 = _ScriptedOpener([_FakeResp(json.dumps({"ok": True, "action": "stored"}).encode("utf-8"), 200)])
            res1 = run_batch(["roastco.com"], state_path=sp, opener=op1, api_base="https://klickymart.com", token="tok-secret-1", sync_opener=sync1)[0]
            self.assertEqual(res1["status"], "new")
            self.assertEqual(op1.requests[0]["url"], "https://roastco.com/robots.txt")
            self.assertEqual(op1.requests[1]["url"], url)
            self.assertEqual(res1["sync"]["synced"], True)
            self.assertEqual(res1["sync"]["action"], "put")
            self.assertEqual(len(sync1.requests), 1)
            self.assertEqual(sync1.requests[0]["url"], "https://klickymart.com/_ingest/merchant-offers")
            self.assertEqual(sync1.requests[0]["headers"].get("Authorization"), "Bearer tok-secret-1")
            sent1 = json.loads(sync1.requests[0]["body"])
            self.assertEqual(sent1["action"], "put")
            self.assertEqual(sent1["domain"], "roastco.com")
            self.assertIn("House Espresso", sent1["manifest"])
            self.assertIn(url, load_state(sp))

            # 2. Reload from disk -> sends If-None-Match + If-Modified-Since -> 304 sends ZERO sync POSTs
            op2 = _ScriptedOpener([
                _FakeResp(robots_allow, 200),
                urllib.error.HTTPError(url, 304, "Not Modified", {"ETag": '"v1"', "Last-Modified": lm}, None),
            ])
            sync2 = _ScriptedOpener([])
            res2 = run_batch(["roastco.com"], state_path=sp, opener=op2, api_base="https://klickymart.com", token="tok-secret-1", sync_opener=sync2)[0]
            self.assertEqual(res2["status"], "not-modified")
            hdrs2 = {k.lower(): v for k, v in op2.requests[1]["headers"].items()}
            self.assertEqual(hdrs2.get("if-none-match"), '"v1"')
            self.assertEqual(hdrs2.get("if-modified-since"), lm)
            self.assertEqual(res2["sync"]["action"], "skipped")
            self.assertEqual(len(sync2.requests), 0)

            # 3. HTTP 404 removes durable state AND sends action=delete to Worker
            op3 = _ScriptedOpener([
                _FakeResp(robots_allow, 200),
                urllib.error.HTTPError(url, 404, "Not Found", {}, None),
            ])
            sync3 = _ScriptedOpener([_FakeResp(json.dumps({"ok": True, "action": "deleted"}).encode("utf-8"), 200)])
            res3 = run_batch(["roastco.com"], state_path=sp, opener=op3, api_base="https://klickymart.com", token="tok-secret-1", sync_opener=sync3)[0]
            self.assertEqual(res3["status"], "revoked-404")
            self.assertNotIn(url, load_state(sp))
            self.assertEqual(res3["sync"]["synced"], True)
            self.assertEqual(res3["sync"]["action"], "delete")
            self.assertEqual(json.loads(sync3.requests[0]["body"]), {"action": "delete", "domain": "roastco.com"})

            # 4. Re-seed and confirm HTTP 410 Gone removes durable state AND sends action=delete to Worker
            op4 = _ScriptedOpener([
                _FakeResp(robots_allow, 200),
                _FakeResp(raw, 200, {"ETag": '"v2"'}),
                _FakeResp(robots_allow, 200),
                urllib.error.HTTPError(url, 410, "Gone", {}, None),
            ])
            sync4 = _ScriptedOpener([
                _FakeResp(json.dumps({"ok": True, "action": "stored"}).encode("utf-8"), 200),
                _FakeResp(json.dumps({"ok": True, "action": "deleted"}).encode("utf-8"), 200),
            ])
            r_put = run_batch(["roastco.com"], state_path=sp, opener=op4, api_base="https://klickymart.com", token="tok-secret-1", sync_opener=sync4)[0]
            self.assertEqual(r_put["status"], "new")
            self.assertIn(url, load_state(sp))
            r_410 = run_batch(["roastco.com"], state_path=sp, opener=op4, api_base="https://klickymart.com", token="tok-secret-1", sync_opener=sync4)[0]
            self.assertEqual(r_410["status"], "revoked-410")
            self.assertNotIn(url, load_state(sp))
            self.assertEqual(r_410["sync"]["synced"], True)
            self.assertEqual(r_410["sync"]["action"], "delete")
            self.assertEqual(json.loads(sync4.requests[1]["body"]), {"action": "delete", "domain": "roastco.com"})

    def test_robots_disallow_3xx_redirect_403_manifest_redirect_oversized_and_unsolicited_304(self):
        url = f"https://roastco.com{MERCHANT_OFFERS_PATH}"
        robots_url = "https://roastco.com/robots.txt"

        # robots.txt Disallow blocks manifest fetch
        op_dis = _ScriptedOpener([_FakeResp(b"User-agent: *\nDisallow: /.well-known/\n", 200)])
        r_dis = fetch_merchant_offers_manifest("roastco.com", {}, opener=op_dis)
        self.assertEqual(r_dis["status"], "robots")
        self.assertEqual(len(op_dis.requests), 1)

        # robots.txt 301 & 302 redirects MUST fail closed (never fetch manifest)
        for code in (301, 302, 307, 308):
            op_r3 = _ScriptedOpener([urllib.error.HTTPError(robots_url, code, "Moved", {"Location": "https://other.example/robots.txt"}, None)])
            r_r3 = fetch_merchant_offers_manifest("roastco.com", {}, opener=op_r3)
            self.assertEqual(r_r3["status"], "robots-error", f"robots HTTP {code} must fail closed")
            self.assertEqual(len(op_r3.requests), 1)

        # robots.txt 403 fails closed
        op_403 = _ScriptedOpener([urllib.error.HTTPError(robots_url, 403, "Forbidden", {}, None)])
        r_403 = fetch_merchant_offers_manifest("roastco.com", {}, opener=op_403)
        self.assertEqual(r_403["status"], "robots-error")
        self.assertEqual(len(op_403.requests), 1)

        # robots.txt 404 proceeds, manifest 302 redirect refused
        op_redir = _ScriptedOpener([
            urllib.error.HTTPError(robots_url, 404, "Not Found", {}, None),
            urllib.error.HTTPError(url, 302, "Found", {"Location": "https://evil.example/offers.json"}, None),
        ])
        r_redir = fetch_merchant_offers_manifest("roastco.com", {}, opener=op_redir)
        self.assertEqual(r_redir["status"], "redirect-refused")
        self.assertEqual(r_redir["redirect_target"], "evil.example")

        # Oversized manifest (> 512 KiB) refused
        op_big = _ScriptedOpener([
            _FakeResp(b"User-agent: *\nAllow: /\n", 200),
            _FakeResp(b"x" * (MAX_MANIFEST_BYTES + 10), 200),
        ])
        r_big = fetch_merchant_offers_manifest("roastco.com", {}, opener=op_big)
        self.assertEqual(r_big["status"], "too-large")

        # Unsolicited 304 without prior validator refused
        op_304 = _ScriptedOpener([
            _FakeResp(b"User-agent: *\nAllow: /\n", 200),
            urllib.error.HTTPError(url, 304, "Not Modified", {}, None),
        ])
        r_304 = fetch_merchant_offers_manifest("roastco.com", {}, opener=op_304)
        self.assertEqual(r_304["status"], "304-without-validator")


    def test_failed_worker_put_and_delete_retry_on_subsequent_304_and_404(self):
        m = _manifest("roastco.com", 2.675)
        raw = json.dumps(m).encode("utf-8")
        robots_allow = b"User-agent: *\nAllow: /\n"
        url = f"https://roastco.com{MERCHANT_OFFERS_PATH}"
        ingest_url = "https://klickymart.com/_ingest/merchant-offers"

        with tempfile.TemporaryDirectory() as td:
            sp = os.path.join(td, "retry-state.json")

            # 1. Initial 200 fetch succeeds, but Worker PUT fails (HTTP 500) -> state saved with synced_hash=None
            op1 = _ScriptedOpener([_FakeResp(robots_allow, 200), _FakeResp(raw, 200, {"ETag": '"e1"'})])
            sync1 = _ScriptedOpener([urllib.error.HTTPError(ingest_url, 500, "Internal Error", {}, None)])
            r1 = run_batch(["roastco.com"], state_path=sp, opener=op1, api_base="https://klickymart.com", token="tok-retry", sync_opener=sync1)[0]
            self.assertEqual(r1["status"], "new")
            self.assertEqual(r1["sync"]["synced"], False)
            self.assertIsNone(load_state(sp)[url]["synced_hash"])

            # 2. Next crawl gets 304 Not Modified -> MUST retry Worker PUT because synced_hash != payload_sha256
            op2 = _ScriptedOpener([
                _FakeResp(robots_allow, 200),
                urllib.error.HTTPError(url, 304, "Not Modified", {"ETag": '"e1"'}, None),
            ])
            sync2 = _ScriptedOpener([_FakeResp(json.dumps({"ok": True, "action": "stored"}).encode("utf-8"), 200)])
            r2 = run_batch(["roastco.com"], state_path=sp, opener=op2, api_base="https://klickymart.com", token="tok-retry", sync_opener=sync2)[0]
            self.assertEqual(r2["status"], "not-modified")
            self.assertEqual(r2["sync"]["synced"], True)
            self.assertEqual(r2["sync"]["action"], "put")
            self.assertEqual(len(sync2.requests), 1)
            self.assertEqual(load_state(sp)[url]["synced_hash"], r1["payload_sha256"])

            # 3. Third crawl gets 304 Not Modified -> now synced_hash matches, so ZERO sync requests are sent
            op3 = _ScriptedOpener([
                _FakeResp(robots_allow, 200),
                urllib.error.HTTPError(url, 304, "Not Modified", {"ETag": '"e1"'}, None),
            ])
            sync3 = _ScriptedOpener([])
            r3 = run_batch(["roastco.com"], state_path=sp, opener=op3, api_base="https://klickymart.com", token="tok-retry", sync_opener=sync3)[0]
            self.assertEqual(r3["status"], "not-modified")
            self.assertEqual(r3["sync"]["action"], "skipped")
            self.assertEqual(len(sync3.requests), 0)

            # 4. Merchant removes manifest (404), Worker DELETE fails (503) -> manifest cleared & pending_delete persisted
            op4 = _ScriptedOpener([
                _FakeResp(robots_allow, 200),
                urllib.error.HTTPError(url, 404, "Not Found", {}, None),
            ])
            sync4 = _ScriptedOpener([urllib.error.HTTPError(ingest_url, 503, "Unavailable", {}, None)])
            r4 = run_batch(["roastco.com"], state_path=sp, opener=op4, api_base="https://klickymart.com", token="tok-retry", sync_opener=sync4)[0]
            self.assertEqual(r4["status"], "revoked-404")
            self.assertEqual(r4["sync"]["synced"], False)
            st4 = load_state(sp)
            self.assertTrue(st4[url].get("pending_delete"))
            self.assertNotIn("manifest", st4[url])

            # 5. Next crawl sees 404 again -> retries Worker DELETE -> succeeds and removes state entry completely
            op5 = _ScriptedOpener([
                _FakeResp(robots_allow, 200),
                urllib.error.HTTPError(url, 404, "Not Found", {}, None),
            ])
            sync5 = _ScriptedOpener([_FakeResp(json.dumps({"ok": True, "action": "deleted"}).encode("utf-8"), 200)])
            r5 = run_batch(["roastco.com"], state_path=sp, opener=op5, api_base="https://klickymart.com", token="tok-retry", sync_opener=sync5)[0]
            self.assertEqual(r5["status"], "revoked-404")
            self.assertEqual(r5["sync"]["synced"], True)
            self.assertEqual(r5["sync"]["action"], "delete")
            self.assertNotIn(url, load_state(sp))


if __name__ == "__main__":
    unittest.main()
