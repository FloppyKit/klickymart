"""Offline unit tests for GO-KM-STEP6 domain-hosted /.well-known/klickymart-offers.json fetcher."""
import email.message
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import merchant_offers
from offers import load_state
from ua import UA


class _FakeResp:
    def __init__(self, status, body, headers=None):
        self.status = status
        self._body = body.encode("utf-8") if isinstance(body, str) else body
        msg = email.message.Message()
        for k, v in (headers or {}).items():
            msg[k] = v
        self.headers = msg

    def read(self, n=-1):
        return self._body[:n] if n and n > 0 else self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _http_err(url, code, headers=None):
    msg = email.message.Message()
    for k, v in (headers or {}).items():
        msg[k] = v
    return urllib.error.HTTPError(url, code, f"HTTP {code}", msg, io.BytesIO(b""))


class _FakeOpener:
    def __init__(self, fn):
        self.fn = fn
        self.requests = []

    def open(self, req, timeout=20):
        self.requests.append(req)
        return self.fn(req)


class MerchantOffersFetcherTests(unittest.TestCase):
    def _sample_manifest(self, price=15.5):
        return {
            "schema": merchant_offers.MERCHANT_OFFERS_SCHEMA,
            "domain": "roastco.com",
            "updated_at": "2026-12-06T12:00:00Z",
            "offers": [
                {"name": "House Espresso", "price": price, "currency": "USD", "url": "https://roastco.com/p/esp"}
            ],
        }

    def test_default_robots_fetch_etag_last_modified_304_and_durable_404_410_revocation(self):
        manifest = self._sample_manifest(15.5)
        lm = "Sun, 06 Dec 2026 12:00:00 GMT"
        mode = {"step": 1}

        def handler(req):
            self.assertEqual(req.get_header("User-agent"), UA)
            if req.full_url.endswith("/robots.txt"):
                return _FakeResp(200, "User-agent: *\nAllow: /\n")
            if mode["step"] == 1:
                self.assertIsNone(req.get_header("If-none-match"))
                self.assertIsNone(req.get_header("If-modified-since"))
                return _FakeResp(200, json.dumps(manifest), {"ETag": '"m1"', "Last-Modified": lm})
            if mode["step"] == 2:
                self.assertEqual(req.get_header("If-none-match"), '"m1"')
                self.assertEqual(req.get_header("If-modified-since"), lm)
                raise _http_err(req.full_url, 304, {"ETag": '"m1"'})
            if mode["step"] == 3:
                raise _http_err(req.full_url, 404)
            if mode["step"] == 4:
                return _FakeResp(200, json.dumps(manifest), {"Last-Modified": lm})
            raise _http_err(req.full_url, 410)

        with tempfile.TemporaryDirectory() as td:
            state_path = os.path.join(td, "merchant-offers-state.json")
            opener = _FakeOpener(handler)

            # Pass 1: fetches robots.txt automatically (rp=None), then manifest, persists state to disk
            r1 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state_path=state_path, opener=opener, now_fn=lambda: "2026-12-06T12:00:00Z")
            self.assertEqual(r1["status"], "new")
            self.assertEqual(r1["etag"], '"m1"')
            self.assertEqual(r1["last_modified"], lm)
            self.assertEqual(opener.requests[0].full_url, "https://roastco.com/robots.txt")
            self.assertIn(r1["url"], load_state(state_path))

            # Pass 2: reloads from state_path, sends both If-None-Match and If-Modified-Since, receives 304
            mode["step"] = 2
            r2 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state_path=state_path, opener=opener, now_fn=lambda: "2026-12-07T12:00:00Z")
            self.assertEqual(r2["status"], "unchanged-304")
            self.assertEqual(load_state(state_path)[r1["url"]]["unchanged_streak"], 1)

            # Pass 3: 404 revokes and durably removes entry from disk
            mode["step"] = 3
            r3 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state_path=state_path, opener=opener, now_fn=lambda: "2026-12-08T12:00:00Z")
            self.assertEqual(r3["status"], "revoked-404")
            self.assertNotIn(r1["url"], load_state(state_path))

            # Pass 4 + 5: re-populate with Last-Modified only, then 410 Gone durably removes entry from disk
            mode["step"] = 4
            r4 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state_path=state_path, opener=opener, now_fn=lambda: "2026-12-09T12:00:00Z")
            self.assertEqual(r4["status"], "new")
            self.assertIn(r4["url"], load_state(state_path))

            mode["step"] = 5
            r5 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state_path=state_path, opener=opener, now_fn=lambda: "2026-12-10T12:00:00Z")
            self.assertEqual(r5["status"], "revoked-410")
            self.assertIsNone(r5["manifest"])
            self.assertNotIn(r4["url"], load_state(state_path))

    def test_robots_disallow_robots_403_redirect_oversized_and_unsolicited_304(self):
        # Default rp=None enforces robots.txt Disallow: /.well-known/
        def dis_handler(req):
            if req.full_url.endswith("/robots.txt"):
                return _FakeResp(200, "User-agent: *\nDisallow: /.well-known/\n")
            self.fail("must not fetch manifest when robots.txt disallows")

        r_dis = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state={}, opener=_FakeOpener(dis_handler))
        self.assertEqual(r_dis["status"], "robots-skip")

        # Default rp=None fails closed when robots.txt returns 403
        def r403_handler(req):
            if req.full_url.endswith("/robots.txt"):
                raise _http_err(req.full_url, 403)
            self.fail("must fail closed on robots 403")

        r_403 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state={}, opener=_FakeOpener(r403_handler))
        self.assertEqual(r_403["status"], "robots-skip")

        def allow_robots_then(fn):
            def _h(req):
                if req.full_url.endswith("/robots.txt"):
                    return _FakeResp(200, "User-agent: *\nAllow: /\n")
                return fn(req)
            return _FakeOpener(_h)

        # Redirect refused
        r_red = merchant_offers.fetch_merchant_offers_manifest(
            "roastco.com",
            state={},
            opener=allow_robots_then(lambda req: (_ for _ in ()).throw(_http_err(req.full_url, 302, {"Location": "https://evil.example/offers.json"}))),
        )
        self.assertEqual(r_red["status"], "redirect-refused")

        # Oversized payload refused
        r_big = merchant_offers.fetch_merchant_offers_manifest(
            "roastco.com",
            state={},
            opener=allow_robots_then(lambda req: _FakeResp(200, "x" * (merchant_offers.MAX_MANIFEST_BYTES + 10))),
        )
        self.assertEqual(r_big["status"], "too-large")

        # Unsolicited 304 without stored validator fails closed
        state = {"https://roastco.com/.well-known/klickymart-offers.json": {"manifest": self._sample_manifest(), "etag": None, "last_modified": None}}
        r_u = merchant_offers.fetch_merchant_offers_manifest(
            "roastco.com",
            state=state,
            opener=allow_robots_then(lambda req: (_ for _ in ()).throw(_http_err(req.full_url, 304))),
        )
        self.assertEqual(r_u["status"], "304-without-validator")
        self.assertIsNone(r_u["manifest"])

    def test_canonical_hash_matches_worker_vector_across_numeric_forms(self):
        vec_int = {
            "schema": "klickymart-offers/1",
            "domain": "roastco.com",
            "updated_at": "2026-12-06T12:00:00Z",
            "offers": [
                {"url": "https://roastco.com/p/1", "price": 15, "name": "Int Price", "currency": "USD"},
                {"url": "https://roastco.com/p/2", "price": 15.5, "name": "Half Price", "currency": "USD"},
                {"url": "https://roastco.com/p/3", "price": 0.01, "name": "Penny Price", "currency": "USD"},
                {"url": "https://roastco.com/p/4", "price": 1234.56, "name": "Large Price", "currency": "USD"},
            ],
        }
        vec_flt = {
            "schema": "klickymart-offers/1",
            "domain": "roastco.com",
            "updated_at": "2026-12-06T12:00:00Z",
            "offers": [
                {"currency": "USD", "name": "Int Price", "price": 15.0, "url": "https://roastco.com/p/1"},
                {"currency": "USD", "name": "Half Price", "price": 15.50, "url": "https://roastco.com/p/2"},
                {"currency": "USD", "name": "Penny Price", "price": 0.01, "url": "https://roastco.com/p/3"},
                {"currency": "USD", "name": "Large Price", "price": 1234.56, "url": "https://roastco.com/p/4"},
            ],
        }
        expected = "f317423a1719f7e4f5435603954b862b82d010e4e54b0febfd99d721825e33fd"  # secret-scan: allow (test vector sha256)
        self.assertEqual(merchant_offers.canonical_offers_payload_hash(vec_int), expected)
        self.assertEqual(merchant_offers.canonical_offers_payload_hash(vec_flt), expected)


if __name__ == "__main__":
    unittest.main()
