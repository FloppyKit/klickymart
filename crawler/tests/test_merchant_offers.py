"""Offline unit tests for GO-KM-STEP6 domain-hosted /.well-known/klickymart-offers.json fetcher."""
import email.message
import io
import json
import os
import sys
import unittest
import urllib.error
import urllib.robotparser

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import merchant_offers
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

    def test_conditional_etag_304_and_404_auto_revocation(self):
        state = {}
        manifest = self._sample_manifest(15.5)
        mode = {"step": 1}

        def handler(req):
            self.assertEqual(req.get_header("User-agent"), UA)
            if mode["step"] == 1:
                self.assertIsNone(req.get_header("If-none-match"))
                return _FakeResp(200, json.dumps(manifest), {"ETag": '"m1"'})
            if mode["step"] == 2:
                self.assertEqual(req.get_header("If-none-match"), '"m1"')
                raise _http_err(req.full_url, 304, {"ETag": '"m1"'})
            raise _http_err(req.full_url, 404)

        opener = _FakeOpener(handler)
        r1 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state=state, opener=opener, now_fn=lambda: "2026-12-06T12:00:00Z")
        self.assertEqual(r1["status"], "new")
        self.assertEqual(r1["etag"], '"m1"')
        self.assertEqual(len(r1["payload_sha256"]), 64)

        mode["step"] = 2
        r2 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state=state, opener=opener, now_fn=lambda: "2026-12-07T12:00:00Z")
        self.assertEqual(r2["status"], "unchanged-304")
        self.assertEqual(r2["manifest"]["offers"][0]["price"], 15.5)
        self.assertEqual(state[r1["url"]]["unchanged_streak"], 1)

        # File removed (404) -> clears cached override immediately
        mode["step"] = 3
        r3 = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state=state, opener=opener, now_fn=lambda: "2026-12-08T12:00:00Z")
        self.assertEqual(r3["status"], "revoked-404")
        self.assertIsNone(r3["manifest"])
        self.assertNotIn(r1["url"], state)

    def test_refuses_redirect_robots_oversized_and_unsolicited_304(self):
        rp = urllib.robotparser.RobotFileParser()
        rp.parse(["User-agent: *", "Disallow: /.well-known/"])
        opener = _FakeOpener(lambda req: self.fail("should not fetch when robots disallows"))
        r_rob = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state={}, opener=opener, rp=rp)
        self.assertEqual(r_rob["status"], "robots-skip")

        # Redirect refused
        redir = _FakeOpener(lambda req: (_ for _ in ()).throw(_http_err(req.full_url, 302, {"Location": "https://evil.example/offers.json"})))
        r_red = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state={}, opener=redir)
        self.assertEqual(r_red["status"], "redirect-refused")

        # Oversized payload refused
        big = _FakeOpener(lambda req: _FakeResp(200, "x" * (merchant_offers.MAX_MANIFEST_BYTES + 10)))
        r_big = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state={}, opener=big)
        self.assertEqual(r_big["status"], "too-large")

        # Unsolicited 304 without stored validator fails closed
        state = {"https://roastco.com/.well-known/klickymart-offers.json": {"manifest": self._sample_manifest(), "etag": None, "last_modified": None}}
        unsol = _FakeOpener(lambda req: (_ for _ in ()).throw(_http_err(req.full_url, 304)))
        r_u = merchant_offers.fetch_merchant_offers_manifest("roastco.com", state=state, opener=unsol)
        self.assertEqual(r_u["status"], "304-without-validator")
        self.assertIsNone(r_u["manifest"])


    def test_canonical_hash_matches_worker_vector(self):
        vec = {
            "schema": "klickymart-offers/1",
            "domain": "roastco.com",
            "updated_at": "2026-12-06T12:00:00Z",
            "offers": [{"url": "https://roastco.com/p/esp", "price": 15.5, "name": "House Espresso", "currency": "USD"}],
        }
        self.assertEqual(merchant_offers.canonical_offers_payload_hash(vec), "2acb87b055cbb7e1c2f8b4bb3bf9af268decb3d52a7959a0ff79823abe8b361e")  # secret-scan: allow (test vector sha256)


if __name__ == "__main__":
    unittest.main()
