"""Offline unit tests for GO-KM-STEP3 conditional offers fetch, fingerprinting, and store name extraction."""
import email.message
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
import urllib.robotparser
from unittest import mock

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import enrich_names
import offers
from ua import UA


class _FakeResponse:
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

    def __exit__(self, exc_type, exc, tb):
        return False


def _http_error(url, code, headers=None):
    msg = email.message.Message()
    for k, v in (headers or {}).items():
        msg[k] = v
    return urllib.error.HTTPError(url, code, f"HTTP {code}", msg, io.BytesIO(b""))


class ConditionalOffersTests(unittest.TestCase):
    def test_state_load_save_roundtrip_and_missing(self):
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "nested", "state.json")
            self.assertEqual(offers.load_state(p), {})
            sample = {
                "https://shop.example/products.json?limit=250": {
                    "etag": '"abc123"',
                    "last_modified": "Sun, 06 Dec 2026 00:00:00 GMT",
                    "offers_hash": "deadbeef",
                    "offers": [],
                    "last_checked": "2026-12-06T00:00:00Z",
                    "last_changed": "2026-12-05T00:00:00Z",
                    "unchanged_streak": 2,
                }
            }
            offers.save_state(p, sample)
            self.assertEqual(offers.load_state(p), sample)

    def test_sends_conditional_headers_when_validators_present_and_omits_when_missing(self):
        seen_requests = []
        sleeps = []

        def fake_urlopen(req, timeout=25):
            seen_requests.append(req)
            if req.get_header("If-none-match") == '"v1"':
                raise _http_error(req.full_url, 304, {"ETag": '"v1"'})
            return _FakeResponse(200, '{"products":[]}', {"ETag": '"v1"', "Last-Modified": "Sat, 05 Dec 2026 12:00:00 GMT"})

        site = offers.Site("shop.example", "https://shop.example", sleep_fn=sleeps.append)
        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            st1, body1, hdrs1 = site.get_conditional("https://shop.example/products.json?limit=250", state_entry=None)
            self.assertEqual(st1, 200)
            self.assertEqual(body1, '{"products":[]}')
            self.assertEqual(hdrs1.get("ETag"), '"v1"')
            self.assertIsNone(seen_requests[0].get_header("If-none-match"))
            self.assertIsNone(seen_requests[0].get_header("If-modified-since"))
            self.assertEqual(seen_requests[0].get_header("User-agent"), UA)

            st2, body2, hdrs2 = site.get_conditional(
                "https://shop.example/products.json?limit=250",
                state_entry={"etag": '"v1"', "last_modified": "Sat, 05 Dec 2026 12:00:00 GMT"},
            )
            self.assertEqual(st2, 304)
            self.assertEqual(body2, "")
            self.assertEqual(seen_requests[1].get_header("If-none-match"), '"v1"')
            self.assertEqual(seen_requests[1].get_header("If-modified-since"), "Sat, 05 Dec 2026 12:00:00 GMT")
            self.assertEqual(sleeps, [offers.PACE_SECONDS])

    def test_robots_and_max_req_enforced_by_get_conditional(self):
        rp = urllib.robotparser.RobotFileParser()
        rp.parse(["User-agent: *", "Disallow: /private/"])
        site = offers.Site("shop.example", "https://shop.example", sleep_fn=lambda _: None)
        site.rp = rp

        with mock.patch("urllib.request.urlopen") as mopen:
            st, body, _ = site.get_conditional("https://shop.example/private/p.json", state_entry={"etag": '"x"'})
            self.assertEqual(st, "robots")
            self.assertEqual(body, "")
            mopen.assert_not_called()

            site.n = offers.MAX_REQ
            st_max, _, _ = site.get_conditional("https://shop.example/public.json", state_entry={"etag": '"x"'})
            self.assertIsNone(st_max)
            mopen.assert_not_called()

    def test_reconcile_304_preserves_prior_offers_and_original_timestamp(self):
        url = "https://shop.example/products.json?limit=250"
        state = {}
        raw_offers = [
            {"domain": "shop.example", "key": {"sku": "A1", "name": "Beans"}, "price": 18.0, "cur": "USD", "stock": "in", "url": "https://shop.example/p/a1", "method": "shopify-json", "src": url}
        ]
        r1 = offers.reconcile_offers_state(url, 200, raw_offers, {"ETag": '"e1"', "Last-Modified": "Fri, 04 Dec 2026 10:00:00 GMT"}, state, now="2026-12-05T10:00:00Z")
        self.assertEqual(r1["status"], "new")
        self.assertEqual(r1["offers"][0]["t"], "2026-12-05T10:00:00Z")
        self.assertEqual(state[url]["unchanged_streak"], 0)

        r2 = offers.reconcile_offers_state(url, 304, [], {"ETag": '"e1"'}, state, now="2026-12-06T10:00:00Z")
        self.assertEqual(r2["status"], "unchanged-304")
        self.assertEqual(len(r2["offers"]), 1)
        self.assertEqual(r2["offers"][0]["price"], 18.0)
        self.assertEqual(r2["offers"][0]["t"], "2026-12-05T10:00:00Z")
        self.assertEqual(state[url]["last_checked"], "2026-12-06T10:00:00Z")
        self.assertEqual(state[url]["last_changed"], "2026-12-05T10:00:00Z")
        self.assertEqual(state[url]["unchanged_streak"], 1)

    def test_reconcile_200_same_hash_preserves_t_and_price_change_resets_streak(self):
        url = "https://shop.example/p/grinder"
        state = {}
        o1 = [
            {"domain": "shop.example", "key": {"sku": "G1", "name": "Grinder"}, "price": 199.0, "cur": "USD", "stock": "in", "url": url, "method": "jsonld", "src": url},
            {"domain": "shop.example", "key": {"sku": "G2", "name": "Burrs"}, "price": 49.0, "cur": "USD", "stock": "in", "url": url, "method": "jsonld", "src": url},
        ]
        offers.reconcile_offers_state(url, 200, o1, {}, state, now="2026-12-01T00:00:00Z")
        # Same offers in reversed order and no HTTP validators -> hash still matches, original t preserved
        o1_reordered = [dict(o1[1], checked_at="2026-12-02T00:00:00Z"), dict(o1[0], checked_at="2026-12-02T00:00:00Z")]
        r2 = offers.reconcile_offers_state(url, 200, o1_reordered, {"ETag": '"e2"'}, state, now="2026-12-02T00:00:00Z")
        self.assertEqual(r2["status"], "unchanged-hash")
        self.assertEqual(state[url]["unchanged_streak"], 1)
        self.assertEqual(state[url]["last_changed"], "2026-12-01T00:00:00Z")
        self.assertEqual(state[url]["etag"], '"e2"')
        self.assertTrue(all(x["t"] == "2026-12-01T00:00:00Z" for x in r2["offers"]))

        # Price changes -> updates offers, stamps new t, resets streak to 0
        o_changed = [dict(o1[0], price=179.0), o1[1]]
        r3 = offers.reconcile_offers_state(url, 200, o_changed, {"ETag": '"e3"'}, state, now="2026-12-03T00:00:00Z")
        self.assertEqual(r3["status"], "changed")
        self.assertEqual(state[url]["unchanged_streak"], 0)
        self.assertEqual(state[url]["last_changed"], "2026-12-03T00:00:00Z")
        self.assertEqual(r3["offers"][0]["price"], 179.0)
        self.assertEqual(r3["offers"][0]["t"], "2026-12-03T00:00:00Z")

    def test_missing_validator_does_not_skip_and_304_without_prior_or_validator_fails_closed(self):
        state = {}
        r = offers.reconcile_offers_state("https://shop.example/p/x", 304, [], {}, state, now="2026-12-06T00:00:00Z")
        self.assertEqual(r["status"], "304-without-prior")
        self.assertEqual(r["offers"], [])

        # Prior offers exist, but neither ETag nor Last-Modified was stored: unsolicited 304 must fail closed.
        url = "https://shop.example/p/no-validators"
        raw = [{"domain": "shop.example", "key": {"sku": "NV1", "name": "Mug"}, "price": 12.0, "cur": "USD", "stock": "in", "url": url, "method": "jsonld", "src": url}]
        offers.reconcile_offers_state(url, 200, raw, {}, state, now="2026-12-05T00:00:00Z")
        self.assertIsNone(state[url]["etag"])
        self.assertIsNone(state[url]["last_modified"])
        r2 = offers.reconcile_offers_state(url, 304, [], {}, state, now="2026-12-06T00:00:00Z")
        self.assertEqual(r2["status"], "304-without-validator")
        self.assertEqual(r2["offers"], [])
        self.assertEqual(state[url]["unchanged_streak"], 0)
        self.assertEqual(state[url]["last_checked"], "2026-12-05T00:00:00Z")

    def test_crawl_end_to_end_offline_304_reuses_offers_and_skips_currency_refetch(self):
        state = {}
        calls = []
        products_payload = json.dumps({
            "products": [
                {"title": "House Espresso", "vendor": "RoastCo", "handle": "house-espresso", "variants": [{"id": 42, "title": "Default Title", "price": "16.50", "available": True, "sku": "ESP-1"}]}
            ]
        })
        product_html = '<html><head><script type="application/ld+json">{"@type":"Product","name":"House Espresso","offers":{"@type":"Offer","price":"16.50","priceCurrency":"USD","availability":"https://schema.org/InStock"}}</script></head></html>'

        def fake_urlopen(req, timeout=25):
            calls.append((req.full_url, req.get_header("If-none-match")))
            if req.full_url.endswith("/robots.txt"):
                return _FakeResponse(200, "User-agent: *\nAllow: /\n")
            if "/products.json" in req.full_url:
                if req.get_header("If-none-match") == '"shop-etag-1"':
                    raise _http_error(req.full_url, 304, {"ETag": '"shop-etag-1"'})
                return _FakeResponse(200, products_payload, {"ETag": '"shop-etag-1"'})
            if "/products/house-espresso" in req.full_url:
                return _FakeResponse(200, product_html)
            raise _http_error(req.full_url, 404)

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            res1 = offers.crawl({"d": "roastco.example", "base": "https://roastco.example"}, state=state, sleep_fn=lambda _: None, now_fn=lambda: "2026-12-05T08:00:00Z")
            self.assertEqual(res1["shopify"], True)
            self.assertGreaterEqual(len(res1["offers"]), 1)
            self.assertEqual(res1["conditional_status"]["https://roastco.example/products.json?limit=250"], "new")
            self.assertEqual(res1["offers"][0]["t"], "2026-12-05T08:00:00Z")

            calls.clear()
            res2 = offers.crawl({"d": "roastco.example", "base": "https://roastco.example"}, state=state, sleep_fn=lambda _: None, now_fn=lambda: "2026-12-06T08:00:00Z")
            self.assertEqual(res2["conditional_status"]["https://roastco.example/products.json?limit=250"], "unchanged-304")
            self.assertEqual(res2["offers"][0]["t"], "2026-12-05T08:00:00Z")
            self.assertEqual(res2["offers"][0]["checked_at"], "2026-12-06T08:00:00Z")
            # Second pass only hit robots.txt + products.json (with If-None-Match), never refetched the product HTML
            self.assertEqual(calls, [
                ("https://roastco.example/robots.txt", None),
                ("https://roastco.example/products.json?limit=250", '"shop-etag-1"'),
            ])


class EnrichNamesTests(unittest.TestCase):
    def test_og_site_name_priority_and_attr_orders(self):
        h1 = '<html><head><meta property="og:site_name" content="Copper &amp; Bean"><title>Ignored | Home</title></head></html>'
        self.assertEqual(enrich_names.extract_store_name(h1, fallback_name="Seed"), ("Copper & Bean", "og:site_name"))
        h2 = "<html><head><meta content='Northwind Gear' property='og:site_name'></head></html>"
        self.assertEqual(enrich_names.extract_store_name(h2), ("Northwind Gear", "og:site_name"))

    def test_application_name_and_title_cleanup(self):
        h_app = '<html><head><meta name="application-name" content="SatShop"><title>Home</title></head></html>'
        self.assertEqual(enrich_names.extract_store_name(h_app), ("SatShop", "application-name"))

        h_title = "<html><head><title>Mesa Roasters | Official Store | Home</title></head></html>"
        self.assertEqual(enrich_names.extract_store_name(h_title), ("Mesa Roasters", "title"))

    def test_generic_or_botwall_title_falls_back_to_btcmap_seed_or_none(self):
        h_cf = "<html><head><title>Just a moment...</title></head></html>"
        self.assertEqual(enrich_names.extract_store_name(h_cf, fallback_name="Alpine Espresso"), ("Alpine Espresso", "btcmap-seed"))
        self.assertEqual(enrich_names.extract_store_name(h_cf), (None, None))
        self.assertEqual(enrich_names.extract_store_name("", fallback_name="  "), (None, None))

    def test_backfill_record_name_preserves_existing_name(self):
        existing = {"d": "a.example", "name": "Existing Name"}
        self.assertEqual(enrich_names.backfill_record_name(existing, fallback_name="Other"), existing)

        missing = {"d": "b.example", "name": None}
        filled = enrich_names.backfill_record_name(missing, html_text="<title>Sunbelt Bike - Home</title>")
        self.assertEqual(filled["name"], "Sunbelt Bike")
        self.assertEqual(filled["name_src"], "title")


if __name__ == "__main__":
    unittest.main()
