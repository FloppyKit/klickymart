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


class OffersUrlAndBatchTests(unittest.TestCase):
    def test_normalize_sitemap_and_reject_cross_domain_and_bad_schemes(self):
        base, domain = "https://shop.example", "shop.example"
        self.assertEqual(offers._normalize_site_url("//sitemap.xml", base, domain, allow_xml=True), "https://shop.example/sitemap.xml")
        self.assertEqual(offers._normalize_site_url("//sitemap_index.xml.gz", base, domain, allow_xml=True), "https://shop.example/sitemap_index.xml.gz")
        self.assertEqual(offers._normalize_site_url("/sitemap.xml", base, domain, allow_xml=True), "https://shop.example/sitemap.xml")
        self.assertEqual(
            offers._normalize_site_url("//www.shop.example/sitemap.xml", base, domain, allow_xml=True),
            "https://www.shop.example/sitemap.xml",
        )
        self.assertIsNone(offers._normalize_site_url("https://evil.example/sitemap.xml", base, domain, allow_xml=True))
        self.assertIsNone(offers._normalize_site_url("//evil-shop.example/sitemap.xml", base, domain, allow_xml=True))
        self.assertIsNone(offers._normalize_site_url("javascript:alert(1)", base, domain, allow_xml=True))
        self.assertIsNone(offers._normalize_site_url("mailto:hi@shop.example", base, domain, allow_xml=False))
        self.assertIsNone(offers._normalize_site_url("data:text/html,hi", base, domain, allow_xml=False))
        self.assertIsNone(offers._normalize_site_url("ftp://shop.example/sitemap.xml", base, domain, allow_xml=True))
        self.assertIsNone(offers._normalize_site_url("//site\nmap.xml", base, domain, allow_xml=True))
        self.assertIsNone(offers._normalize_site_url("", base, domain, allow_xml=True))
        self.assertIsNone(offers._normalize_site_url("https://shop.example/cdn/shop/t/theme.css", base, domain, allow_xml=False))
        self.assertFalse(offers._same_domain("evil-shop.example", "shop.example"))
        self.assertFalse(offers._same_domain("shop.example.evil.com", "shop.example"))
        self.assertTrue(offers._same_domain("WWW.Shop.Example", "shop.example"))
        self.assertTrue(offers._same_domain("cdn.shop.example", "www.shop.example"))

    def test_normalize_rejects_userinfo_and_boundary_controls(self):
        base, domain = "https://shop.example", "shop.example"
        for bad in (
            "https://evil.example@shop.example/products/x",
            "https://user:pass@shop.example/products/x",
            "\nhttps://shop.example/products/x",
            "https://shop.example/products/x\t",
            "https://shop.example/pro\r\nducts/x",
            "https://shop.example/products/x\r\n",
        ):
            self.assertIsNone(offers._normalize_site_url(bad, base, domain, allow_xml=False), bad)
            self.assertIsNone(offers._normalize_site_url(bad, base, domain, allow_xml=True), bad)
        self.assertEqual(
            offers._normalize_site_url("  https://shop.example/products/x  ", base, domain),
            "https://shop.example/products/x",
        )

    def test_get_conditional_invalid_url_does_not_raise_or_spend_budget(self):
        sleeps = []
        site = offers.Site("shop.example", "https://shop.example", sleep_fn=sleeps.append)
        with mock.patch("urllib.request.urlopen") as mopen:
            for bad in ("//sitemap.xml", "http://[", "javascript:alert(1)", "ftp://shop.example/x", "", "https://"):
                st, body, hdrs = site.get_conditional(bad)
                self.assertIsNone(st)
                self.assertEqual(body, "")
                self.assertEqual(hdrs, {})
            self.assertEqual(site.n, 0)
            self.assertEqual(sleeps, [])
            mopen.assert_not_called()
            self.assertTrue(site.log and all(code == "invalid-url" for _, code in site.log))

    def test_get_conditional_rejects_userinfo_and_controls_without_spending_budget(self):
        sleeps = []
        site = offers.Site("shop.example", "https://shop.example", sleep_fn=sleeps.append)
        bad_urls = (
            "https://evil.example@shop.example/products/x",
            "https://user:pass@shop.example/products/x",
            "\nhttps://shop.example/products/x",
            "https://shop.example/products/x\t",
            "https://shop.example/pro\r\nducts/x",
            "https://shop.example/products/x\r\n",
        )
        with mock.patch("urllib.request.urlopen") as mopen:
            for bad in bad_urls:
                st, body, hdrs = site.get_conditional(bad)
                self.assertIsNone(st, bad)
                self.assertEqual(body, "")
                self.assertEqual(hdrs, {})
            self.assertEqual(site.n, 0)
            self.assertEqual(sleeps, [])
            mopen.assert_not_called()
            self.assertEqual([code for _, code in site.log], ["invalid-url"] * len(bad_urls))

    def test_crawl_normalizes_sitemaps_and_skips_cross_domain_locs(self):
        fetched = []

        def fake_urlopen(req, timeout=25):
            fetched.append(req.full_url)
            url = req.full_url
            if url.endswith("/robots.txt"):
                return _FakeResponse(200, "\n".join([
                    "User-agent: *",
                    "Allow: /",
                    "Sitemap: //sitemap_index.xml.gz",
                    "Sitemap: /sitemap.xml",
                    "Sitemap: //www.shop.example/sitemap.xml",
                    "Sitemap: https://evil.example/sitemap.xml",
                    "Sitemap: //evil-shop.example/sitemap.xml",
                ]))
            if "/products.json" in url:
                return _FakeResponse(404, "no")
            if url == "https://shop.example/sitemap_index.xml.gz":
                return _FakeResponse(200, "<sitemapindex><loc>//sitemap_products.xml</loc><loc>https://evil.example/products.xml</loc></sitemapindex>")
            if url == "https://shop.example/sitemap_products.xml":
                return _FakeResponse(200, "<urlset><loc>//www.shop.example/products/mug</loc><loc>https://evil-shop.example/products/spoof</loc><loc>https://shop.example/cdn/shop/files/a.png</loc></urlset>")
            if url == "https://www.shop.example/products/mug":
                return _FakeResponse(200, "<html><title>Mug</title></html>")
            raise _http_error(url, 404)

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            res = offers.crawl({"d": "shop.example", "base": "https://shop.example"}, sleep_fn=lambda *_: None, now_fn=lambda: "2026-12-06T00:00:00Z")
        self.assertIn("https://shop.example/sitemap_index.xml.gz", fetched)
        self.assertIn("https://shop.example/sitemap_products.xml", fetched)
        self.assertIn("https://www.shop.example/products/mug", fetched)
        self.assertNotIn("https://evil.example/sitemap.xml", fetched)
        self.assertNotIn("https://evil.example/products.xml", fetched)
        self.assertFalse(any("evil-shop.example" in u for u in fetched))
        self.assertFalse(any(u.endswith(".png") or "/cdn/shop/" in u for u in fetched))
        self.assertEqual(res["why"], "no-structured-offers")

    def test_invalid_sitemap_lines_fall_back_without_raising(self):
        fetched = []

        def fake_urlopen(req, timeout=25):
            fetched.append(req.full_url)
            if req.full_url.endswith("/robots.txt"):
                return _FakeResponse(200, "User-agent: *\nAllow: /\nSitemap: https://evil.example/sitemap.xml\nSitemap: //evil-shop.example/sitemap.xml\n")
            if "/products.json" in req.full_url or req.full_url.endswith("/sitemap.xml"):
                return _FakeResponse(404, "")
            raise _http_error(req.full_url, 404)

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            res = offers.crawl({"d": "shop.example", "base": "https://shop.example"}, sleep_fn=lambda *_: None, now_fn=lambda: "2026-12-06T00:00:00Z")
        self.assertIn("https://shop.example/sitemap.xml", fetched)
        self.assertFalse(any("evil.example" in u or "evil-shop.example" in u for u in fetched))
        self.assertEqual(res["why"], "no-structured-offers")

    def test_homepage_picker_skips_link_tags_assets_and_suffix_hosts(self):
        fetched = []
        html_page = """<html><head>
<link rel="stylesheet" href="/cdn/shop/t/1/assets/theme.css">
<link rel="icon" href="/cdn/shop/files/icon.png">
<link rel="preload" href="/fonts/a.woff2" as="font">
<link href="/products/from-link-tag">
</head><body>
<a href="/products/real-mug">Mug</a>
<a href="https://evil-shop.example/products/spoof">Spoof</a>
<a href="https://notshop.example/products/suffix">Suffix</a>
<a href="/products/photo.png">png</a>
<a href="/products/theme.css">css</a>
<a href="/cdn/shop/products/x">cdn</a>
<a href="/fonts/a.woff2">font</a>
<a HREF='/products/good-item'>Good</a>
<a href="javascript:alert(1)">js</a>
</body></html>"""

        def fake_urlopen(req, timeout=25):
            fetched.append(req.full_url)
            url = req.full_url
            if url.endswith("/robots.txt"):
                return _FakeResponse(200, "User-agent: *\nAllow: /\n")
            if "/products.json" in url or url.endswith("/sitemap.xml"):
                return _FakeResponse(404, "")
            if url.endswith("/") and "/products/" not in url:
                return _FakeResponse(200, html_page)
            if url in ("https://shop.example/products/real-mug", "https://shop.example/products/good-item"):
                return _FakeResponse(200, "<html></html>")
            raise _http_error(url, 404)

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            offers.crawl({"d": "shop.example", "base": "https://shop.example"}, sleep_fn=lambda *_: None, now_fn=lambda: "2026-12-06T00:00:00Z")
        self.assertIn("https://shop.example/products/real-mug", fetched)
        self.assertIn("https://shop.example/products/good-item", fetched)
        banned = ("from-link-tag", "evil-shop.example", "notshop.example", "photo.png", "theme.css", ".woff2", "/cdn/shop/", "javascript:")
        self.assertFalse(any(any(b in u for b in banned) for u in fetched), fetched)

    def test_run_batch_isolates_store_exception_and_finally_saves_state(self):
        def crawl_fn(rec, state=None, sleep_fn=offers.time.sleep, now_fn=offers.iso):
            state[rec["d"]] = {"etag": rec["d"]}
            if rec["d"] == "bad.example":
                raise RuntimeError("boom")
            return {"domain": rec["d"], "offers": [], "why": None}

        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, "out.ndjson")
            state_path = os.path.join(td, "offers-state.json")
            offers.run_batch(
                [{"d": "ok.example"}, {"d": "bad.example"}, {"d": "ok2.example"}],
                out,
                state_path=state_path,
                max_workers=1,
                crawl_fn=crawl_fn,
            )
            rows = [json.loads(l) for l in open(out)]
            self.assertEqual([r["domain"] for r in rows], ["ok.example", "bad.example", "ok2.example"])
            self.assertEqual(rows[1]["why"], "error-RuntimeError")
            self.assertEqual(rows[1]["offers"], [])
            saved = json.load(open(state_path))
            self.assertEqual(set(saved), {"ok.example", "bad.example", "ok2.example"})

            def bad_write(rec, state=None, sleep_fn=offers.time.sleep, now_fn=offers.iso):
                state["kept"] = {"ok": True}
                return {"domain": rec["d"], "offers": [{"bad": {1}}], "why": None}

            state_path2 = os.path.join(td, "offers-state-2.json")
            with self.assertRaises(TypeError):
                offers.run_batch([{"d": "ok.example"}], os.path.join(td, "out2.ndjson"), state_path=state_path2, max_workers=1, crawl_fn=bad_write)
            self.assertEqual(json.load(open(state_path2)), {"kept": {"ok": True}})


if __name__ == "__main__":
    unittest.main()
