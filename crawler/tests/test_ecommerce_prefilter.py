"""Offline tests for the HTTP-only online-store pre-filter. No live fetches."""
import ast
import json
import os
import sys
import urllib.request

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import ecommerce_prefilter as ep
import gate
from ua import UA


SHOPIFY_HTML = """
<html><head>
<script src="https://cdn.shopify.com/s/files/theme.js"></script>
<script>Shopify.shop = "fixture.myshopify.com";</script>
</head><body><a href="/cart.js">cart</a></body></html>
"""

WOO_HTML = """
<html><body>
<link rel="stylesheet" href="/wp-content/plugins/woocommerce/assets/css/woocommerce.css">
<form class="woocommerce-cart" action="/?wc-ajax=get_refreshed_fragments"></form>
<a href="/cart">view cart</a>
</body></html>
"""

SQUARE_STORE_HTML = """
<html><head><script src="https://cdn.editmysite.com/site.js"></script></head>
<body>
<a href="/store">Shop</a>
<a href="/cart">Cart</a>
<button>Add to cart</button>
</body></html>
"""

SQUARE_BOOK_HTML = """
<html><body>
<h1>Book an appointment</h1>
<p>Walk-ins welcome</p>
<a href="https://salon.square.site/book/">Book now</a>
</body></html>
"""

JSONLD_PRODUCT = """
<html><head>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"Product","name":"Mug","offers":{"@type":"Offer","price":"12"}}
</script>
</head><body><p>A mug.</p></body></html>
"""

JSONLD_OFFER_ONLY = """
<html><head>
<script type="application/ld+json">
{"@graph":[{"@type":"WebPage"},{"@type":["Offer"]}]}
</script>
</head><body></body></html>
"""

STOREFRONT_HTML = """
<html><body>
<a href="/products">Products</a>
<a href="/cart">Cart</a>
<button>Add to cart</button>
</body></html>
"""

HAIR_HTML = "<html><body><h1>Welcome to the salon</h1><p>Call us.</p></body></html>"

RESTAURANT_HTML = """
<html><body>
<h1>Local kitchen</h1>
<p>Our menu changes weekly. Opening hours are Tue-Sat.</p>
<p>Visit us downtown.</p>
</body></html>
"""

BOOKING_HTML = """
<html><body>
<a href="/appointments">Appointments</a>
<p>Book now. Book an appointment. Walk-ins welcome.</p>
</body></html>
"""


def test_module_does_not_import_a_browser():
    src = open(ep.__file__, encoding="utf-8").read()
    assert "playwright" not in src.lower()
    tree = ast.parse(src)
    mods = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            mods |= {alias.name.split(".")[0] for alias in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module:
            mods.add(node.module.split(".")[0])
    assert "playwright" not in mods
    assert {"gate", "egress", "ua"} <= mods


def test_shopify_markers():
    got = ep.classify_homepage(SHOPIFY_HTML, url="https://fixture.example/")
    assert got["kind"] == "online-store"
    assert got["platform"] == "shopify"
    assert any("cdn.shopify.com" in s for s in got["signals"])
    assert any("Shopify.shop" in s or "shopify.shop" in s for s in got["signals"])
    assert any("/cart.js" in s for s in got["signals"])

    only_cdn = ep.classify_homepage('<script src="https://cdn.shopify.com/a.js"></script>', url="https://a.example/")
    assert only_cdn["kind"] == "online-store" and only_cdn["platform"] == "shopify"
    only_shop = ep.classify_homepage("<script>Shopify.shop='x';</script>", url="https://a.example/")
    assert only_shop["platform"] == "shopify"
    only_cartjs = ep.classify_homepage('<a href="/cart.js">x</a>', url="https://a.example/")
    assert only_cartjs["platform"] == "shopify"


def test_woocommerce_markers():
    got = ep.classify_homepage(WOO_HTML, url="https://woo.example/")
    assert got["kind"] == "online-store" and got["platform"] == "woocommerce"
    assert any("wp-content/plugins/woocommerce" in s for s in got["signals"])
    assert any("wc-ajax" in s for s in got["signals"])
    assert any("woocommerce-cart" in s for s in got["signals"])


def test_square_online_store_vs_book_page():
    store = ep.classify_homepage(SQUARE_STORE_HTML, url="https://shop.square.site/")
    assert store["kind"] == "online-store" and store["platform"] == "square"
    book = ep.classify_homepage(SQUARE_BOOK_HTML, url="https://salon.square.site/book/")
    assert book["kind"] == "in-person-brochure"
    assert book["platform"] is None
    assert any("book" in s for s in book["signals"])
    # asset marker without store/item/cart is not a Square Online store
    bare = ep.classify_homepage("<p>powered by square-online scheduling</p>", url="https://salon.example/")
    assert bare["kind"] != "online-store"


def test_jsonld_product_and_offer():
    product = ep.classify_homepage(JSONLD_PRODUCT, url="https://mug.example/")
    assert product["kind"] == "online-store"
    assert product["platform"] is None
    assert "jsonld:Product" in product["signals"]
    assert "jsonld:Offer" in product["signals"]
    offer = ep.classify_homepage(JSONLD_OFFER_ONLY, url="https://offer.example/")
    assert offer["kind"] == "online-store"
    assert "jsonld:Offer" in offer["signals"]
    itemlist = ep.classify_homepage(
        '<script type="application/ld+json">{"@type":"ItemList","itemListElement":[]}</script>',
        url="https://list.example/",
    )
    assert itemlist["kind"] == "online-store" and "jsonld:ItemList" in itemlist["signals"]
    online = ep.classify_homepage(
        '<script type="application/ld+json">{"@type":"https://schema.org/OnlineStore"}</script>',
        url="https://os.example/",
    )
    assert online["kind"] == "online-store" and "jsonld:OnlineStore" in online["signals"]
    # visible word Product is not JSON-LD
    plain = ep.classify_homepage("<p>Our product is a haircut.</p>", url="https://cut.example/")
    assert plain["kind"] != "online-store"


def test_generic_storefront_needs_two_markers():
    got = ep.classify_homepage(STOREFRONT_HTML, url="https://gen.example/")
    assert got["kind"] == "online-store" and got["platform"] is None
    assert "storefront:/cart" in got["signals"]
    assert "storefront:/products" in got["signals"]
    assert "storefront:add to cart" in got["signals"]
    one = ep.classify_homepage("<button>Buy now</button>", url="https://one.example/")
    assert one["kind"] == "unclear"
    assert "storefront:buy now" in one["signals"]
    # a host named shop/cart is not a path marker
    hostish = ep.classify_homepage("<p>Welcome</p>", url="https://shop.example/")
    assert hostish["kind"] == "unclear" and hostish["signals"] == []
    hostish_cart = ep.classify_homepage("<p>Welcome</p>", url="https://cart.example/")
    assert "storefront:/cart" not in hostish_cart["signals"]


def test_other_platform_markers():
    cases = [
        ("bigcommerce", "https://cdn11.bigcommerce.com/s.js"),
        ("magento", "Magento_Checkout"),
        ("prestashop", "var prestashop = {id_product: 3};"),
        ("wix", "wix-stores"),
        ("ecwid", "https://app.ecwid.com/script.js"),
        ("snipcart", "https://cdn.snipcart.com/themes/v3/snipcart.js"),
        ("squarespace", "sqs-add-to-cart-button"),
        ("btcpay", "btcpay checkout pay"),
    ]
    for platform, html in cases:
        got = ep.classify_homepage(f"<html>{html}</html>", url="https://p.example/")
        assert got["kind"] == "online-store", platform
        assert got["platform"] == platform, platform


def test_walk_in_brochure_cases():
    hair = ep.classify_homepage(HAIR_HTML, url="https://cuts.example/", osm_shop="hairdresser")
    assert hair["kind"] == "in-person-brochure"
    assert "osm_shop:hairdresser" in hair["signals"]
    titled = ep.classify_homepage(HAIR_HTML, osm_shop="Hairdresser")
    assert titled["kind"] == "in-person-brochure"
    hyphen = ep.classify_homepage("<p>hi</p>", osm_shop="pet-grooming")
    assert hyphen["kind"] == "in-person-brochure"
    restaurant = ep.classify_homepage(RESTAURANT_HTML, url="https://kitchen.example/")
    assert restaurant["kind"] == "in-person-brochure"
    assert any("opening hours" in s for s in restaurant["signals"])
    assert any("our menu" in s for s in restaurant["signals"])
    booking = ep.classify_homepage(BOOKING_HTML, url="https://book.example/book/")
    assert booking["kind"] == "in-person-brochure"
    assert any("/book/" in s or "book now" in s for s in booking["signals"])
    # a real storefront wins over a walk-in osm tag
    both = ep.classify_homepage(SHOPIFY_HTML, url="https://cuts.example/", osm_shop="hairdresser")
    assert both["kind"] == "online-store" and both["platform"] == "shopify"
    # menu plus a cart marker is not the hours/menu brochure rule
    mixed = ep.classify_homepage("<p>Our menu</p><a href='/cart'>cart</a>", url="https://kitchen.example/")
    assert mixed["kind"] == "unclear"


def test_headers_can_carry_a_platform_marker():
    got = ep.classify_homepage("<html></html>", url="https://h.example/", headers={"x-src": "https://cdn.shopify.com/a.js"})
    assert got["kind"] == "online-store" and got["platform"] == "shopify"


def test_pace_floor_and_crawl_default():
    assert ep.crawl_pace() == 3.0
    assert ep.effective_pace(None) == max(2.0, ep.crawl_pace())
    assert ep.effective_pace(0.1) == 2.0
    assert ep.effective_pace(4.5) == 4.5


def test_stored_refusals_do_not_fetch(monkeypatch):
    calls = []

    def fetch(url, timeout=20):
        calls.append(url)
        raise AssertionError("network")

    def boom(*_a, **_k):
        raise AssertionError("dns")

    monkeypatch.setattr(ep.socket if hasattr(ep, "socket") else __import__("socket"), "getaddrinfo", boom)
    blocked = {
        "banned.example": {"status": "blocked-tos", "tos": "bans-automation"},
        "agents.example": {"status": "agents-not-welcome", "tos": None},
    }
    rows = ep.prefilter(
        [{"d": "banned.example", "osm_shop": None}, {"d": "agents.example", "osm_shop": None},
         {"d": "www.banned.example", "osm_shop": None}],
        blocked=blocked, pace=2, fetch=fetch, sleep=lambda _s: None, now=lambda: 0,
    )
    assert calls == []
    by_d = {row["d"]: row for row in rows}
    assert set(by_d) == {"banned.example", "agents.example"}
    assert by_d["banned.example"]["kind"] == "blocked"
    assert "blocked-tos" in by_d["banned.example"]["reason"]
    assert by_d["banned.example"]["http"] is None
    assert by_d["agents.example"]["kind"] == "blocked"
    assert "agents-not-welcome" in by_d["agents.example"]["reason"]


def test_load_blocked_never_downgrades(tmp_path):
    path = tmp_path / "records.ndjson"
    path.write_text("\n".join([
        json.dumps({"d": "WWW.Banned.Example", "status": "blocked-tos", "tos": "bans-automation"}),
        json.dumps({"d": "banned.example", "status": "crawled", "tos": "ok"}),
        json.dumps({"d": "agents.example", "status": "agents-not-welcome", "tos": None}),
        json.dumps({"d": "ok.example", "status": "crawled", "tos": "ok"}),
        "",
    ]))
    blocked = ep.load_blocked(str(path))
    assert blocked["banned.example"]["status"] == "blocked-tos"
    assert blocked["agents.example"]["status"] == "agents-not-welcome"
    assert "ok.example" not in blocked


def test_cli_online_and_brochure_out(tmp_path, monkeypatch):
    cand = tmp_path / "candidates.txt"
    cand.write_text("\n".join([
        "# comment",
        "",
        "banned.example",
        "shop.example  # inline note",
        "salon.example",
        "shop.example",
    ]))
    records = tmp_path / "records.ndjson"
    records.write_text("\n".join([
        json.dumps({"d": "banned.example", "status": "blocked-tos", "tos": "bans-automation"}),
        json.dumps({"d": "quiet.example", "status": "agents-not-welcome", "tos": None}),
    ]) + "\n")
    calls = []
    sleeps = []

    def fetch(url, timeout=20):
        calls.append(url)
        host = url.split("/")[2]
        if host == "shop.example":
            return {"html": SHOPIFY_HTML, "url": url, "headers": {}, "http": 200, "error": None}
        if host == "salon.example":
            return {"html": BOOKING_HTML, "url": "https://salon.example/book/", "headers": {}, "http": 200, "error": None}
        raise AssertionError(url)

    monkeypatch.setattr(ep, "fetch_homepage", fetch)
    monkeypatch.setattr(ep.time, "sleep", lambda s: sleeps.append(s))
    monkeypatch.setattr(ep.time, "monotonic", lambda: 0)
    out = tmp_path / "out" / "prefilter.jsonl"
    online = tmp_path / "online.txt"
    brochure = tmp_path / "brochure.txt"
    rc = ep.main([
        "--candidates", str(cand),
        "--records", str(records),
        "--out", str(out),
        "--online-out", str(online),
        "--brochure-out", str(brochure),
        "--pace", "0.25",
    ])
    assert rc == 0
    assert calls == ["https://shop.example/", "https://salon.example/"]
    assert sleeps == [2.0]
    assert online.read_text(encoding="utf-8").splitlines() == ["shop.example"]
    assert brochure.read_text(encoding="utf-8").splitlines() == ["salon.example"]
    rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    assert [row["d"] for row in rows] == ["banned.example", "shop.example", "salon.example"]
    assert rows[0]["kind"] == "blocked" and rows[0]["http"] is None
    assert rows[1]["kind"] == "online-store" and rows[1]["platform"] == "shopify" and rows[1]["http"] == 200
    assert rows[2]["kind"] == "in-person-brochure"
    for row in rows:
        assert set(row) == {"d", "kind", "platform", "signals", "reason", "http", "ts"}


def test_cli_json_candidates_and_agents_not_welcome(tmp_path, monkeypatch):
    cand = tmp_path / "candidates.json"
    cand.write_text(json.dumps([
        {"website": "https://www.Cuts.Example/about", "osm_shop": "hairdresser"},
        {"host": "Agents.Example", "osm:shop": "clinic"},
        {"d": "menu.example"},
    ]))
    records = tmp_path / "records.ndjson"
    records.write_text(json.dumps({"d": "agents.example", "status": "agents-not-welcome"}) + "\n")
    calls = []

    def fetch(url, timeout=20):
        calls.append(url)
        host = url.split("/")[2]
        if host == "cuts.example":
            return {"html": HAIR_HTML, "url": url, "headers": {}, "http": 200, "error": None}
        if host == "menu.example":
            return {"html": RESTAURANT_HTML, "url": url, "headers": {}, "http": 200, "error": None}
        raise AssertionError(url)

    monkeypatch.setattr(ep, "fetch_homepage", fetch)
    monkeypatch.setattr(ep.time, "sleep", lambda _s: None)
    out = tmp_path / "out.jsonl"
    online = tmp_path / "online.txt"
    brochure = tmp_path / "brochure.txt"
    assert ep.main([
        "--candidates", str(cand), "--records", str(records), "--out", str(out),
        "--online-out", str(online), "--brochure-out", str(brochure),
    ]) == 0
    assert "agents.example" not in "".join(calls)
    assert set(calls) == {"https://cuts.example/", "https://menu.example/"}
    assert online.read_text(encoding="utf-8") == ""
    assert brochure.read_text(encoding="utf-8").splitlines() == ["cuts.example", "menu.example"]
    rows = {json.loads(line)["d"]: json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()}
    assert rows["agents.example"]["kind"] == "blocked"
    assert rows["cuts.example"]["kind"] == "in-person-brochure"
    assert rows["menu.example"]["kind"] == "in-person-brochure"


def test_fetch_uses_gate_egress_and_honest_ua(monkeypatch):
    seen = []

    def egress_check(url):
        seen.append(("egress", url))

    def check(url, purpose="page"):
        seen.append(("gate", url, purpose))
        return "allowed (terms ok)"

    class Resp:
        status = 200
        headers = {"Content-Type": "text/html"}

        def read(self, n):
            return b"<html>ok</html>"

        def geturl(self):
            return "https://x.test/"

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

    def urlopen(req, timeout=20):
        seen.append(("open", req.get_header("User-agent"), timeout))
        return Resp()

    monkeypatch.setattr(ep.egress, "egress_check", egress_check)
    monkeypatch.setattr(ep.gate, "check", check)
    monkeypatch.setattr(ep.urllib.request, "urlopen", urlopen)
    got = ep.fetch_homepage("https://x.test/")
    assert got["http"] == 200 and "ok" in got["html"]
    assert seen[0] == ("egress", "https://x.test/")
    assert seen[1][0] == "gate" and seen[1][1] == "https://x.test/"
    assert seen[2][1] == UA and "FloppyKitMapBot" in seen[2][1]
    assert "Agent/KlickyBot" in UA


def test_gate_refusal_is_blocked_without_urlopen(monkeypatch):
    def check(url, purpose="page"):
        raise gate.GateRefused("https://nope.test/: robots.txt disallows")

    def urlopen(*_a, **_k):
        raise AssertionError("urlopen")

    monkeypatch.setattr(ep.egress, "egress_check", lambda url: None)
    monkeypatch.setattr(ep.gate, "check", check)
    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    with pytest.raises(gate.GateRefused):
        ep.fetch_homepage("https://nope.test/")
    rows = ep.prefilter(
        [{"d": "nope.test", "osm_shop": None}],
        fetch=ep.fetch_homepage, pace=2, sleep=lambda _s: None, now=lambda: 0,
    )
    assert rows[0]["kind"] == "blocked"
    assert rows[0]["http"] is None
    assert "robots" in rows[0]["reason"]


def test_fetch_error_is_error_kind():
    def fetch(url, timeout=20):
        return {"html": "", "url": url, "headers": {}, "http": 503, "error": "HTTP 503"}

    rows = ep.prefilter([{"d": "down.example", "osm_shop": None}], fetch=fetch, pace=2, sleep=lambda _s: None, now=lambda: 0)
    assert rows[0]["kind"] == "error" and rows[0]["http"] == 503


def test_unclear_company_homepage():
    got = ep.classify_homepage("<html><body><h1>Acme consulting</h1><p>Contact us.</p></body></html>", url="https://acme.example/")
    assert got["kind"] == "unclear"
    assert got["platform"] is None
    assert got["signals"] == []
