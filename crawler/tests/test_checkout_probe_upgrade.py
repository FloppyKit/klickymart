"""Offline coverage for the checkout-probe upgrade: discovery, forbidden rails, shipping tri-state, ship.py CLI."""
import json, os, re, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import checkout_probe as P
import checkout_parse as C
import ship

BASE = "https://shop.example"

def test_limits_and_order_guard_still_installed():
    assert P.MAX_LOADS == 24
    assert P.SPACING >= 2
    src = open(os.path.join(os.path.dirname(__file__), "..", "checkout_probe.py")).read()
    assert "order_guard.install(ctx)" in src
    assert src.count(".fill(") == 1
    assert 'tos == "bans-automation"' in src or 'get("tos") == "bans-automation"' in src

def test_jsonld_product_itemlist_offer_and_og():
    html = """<html><head>
    <meta property="og:type" content="product">
    <meta property="og:url" content="https://shop.example/custom/og-item">
    <link rel="canonical" href="https://shop.example/custom/canonical-item">
    <script type="application/ld+json">
    {"@type":"Product","url":"https://shop.example/products/hat",
     "offers":{"@type":"Offer","url":"https://shop.example/offers/hat-offer","price":"9"}}
    </script>
    <script type="application/ld+json">
    {"@graph":[{"@type":"ItemList","itemListElement":[
        {"@type":"ListItem","url":"https://shop.example/p/list-item"},
        {"@type":"ListItem","item":{"@type":"Product","url":"https://evil.example/products/nope"}},
        "https://shop.example/goods/string-item"
    ]}]}
    </script>
    <script type="application/ld+json">{not json</script>
    <script type="application/ld+json">
    {"@type":"Offer","url":"https://other.example/products/cross"}
    </script>
    </head></html>"""
    urls = P.jsonld_product_urls(html, "https://www.shop.example")
    for want in ("https://shop.example/custom/og-item", "https://shop.example/custom/canonical-item",
                 "https://shop.example/products/hat", "https://shop.example/offers/hat-offer",
                 "https://shop.example/p/list-item", "https://shop.example/goods/string-item"):
        assert want in urls, want
    assert all("evil.example" not in u and "other.example" not in u for u in urls)
    website = '<meta content="website" property="og:type"><meta property="og:url" content="https://shop.example/home">'
    assert P.jsonld_product_urls(website, BASE) == []
    rel = '<script type="application/ld+json">{"@type":"Product","url":"/store/p/rel-item"}</script>'
    assert P.jsonld_product_urls(rel, BASE) == ["https://shop.example/store/p/rel-item"]

def test_sitemap_directives_and_product_subsitemap_acceptance():
    robots = "User-agent: *\nAllow: /\nSitemap: https://shop.example/sitemap_index.xml\nSitemap: /product-sitemap.xml\nSitemap: https://evil.example/sitemap.xml\n"
    got = P.sitemap_directive_urls(robots, BASE)
    assert got == ["https://shop.example/sitemap_index.xml", "https://shop.example/product-sitemap.xml"]
    custom = "<urlset><url><loc>https://shop.example/custom-item-xyz</loc><loc>https://shop.example/cart</loc><loc>https://evil.example/products/x</loc></urlset>"
    leaves = P.sitemap_leaf_urls(custom, BASE, from_product_sitemap=True)
    assert leaves == ["https://shop.example/custom-item-xyz"]
    plain = "<urlset><url><loc>https://shop.example/about</loc><loc>https://shop.example/products/hat</loc></urlset>"
    assert P.sitemap_leaf_urls(plain, BASE, from_product_sitemap=False) == ["https://shop.example/products/hat"]
    ranked = P.sitemap_rank("https://shop.example/product-sitemap.xml")
    assert ranked < P.sitemap_rank("https://shop.example/shop-sitemap.xml") < P.sitemap_rank("https://shop.example/sitemap.xml")

class _Resp:
    def __init__(self, text, ok=True):
        self._t, self.ok = text, ok
    def text(self):
        return self._t

class _Site:
    def __init__(self, pages, disallow=()):
        self.pages, self.disallow, self.got = pages, set(disallow), []
        self.request = self
        self.ctx = self
    def allowed(self, url):
        return url not in self.disallow
    def tick(self):
        pass
    def get(self, url, timeout=20000):
        self.got.append(url)
        return _Resp(self.pages.get(url, ""), ok=url in self.pages)

def test_sitemap_products_fetches_seeds_and_limits_subs():
    index = "<sitemapindex>" + "".join(f"<loc>https://shop.example/product-{i}.xml</loc>" for i in range(6)) + "</sitemapindex>"
    pages = {f"https://shop.example/sitemap_index.xml": index}
    for i in range(6):
        pages[f"https://shop.example/product-{i}.xml"] = f"<urlset><loc>https://shop.example/custom-{i}</loc></urlset>"
    site = _Site(pages, disallow={"https://shop.example/product-sitemap.xml"})
    robots = "Sitemap: https://shop.example/sitemap_index.xml\n"
    urls = P.sitemap_products(site, BASE, limit=4, robots_text=robots)
    assert urls == [f"https://shop.example/custom-{i}" for i in range(4)]
    assert "https://shop.example/product-4.xml" not in site.got
    assert "https://shop.example/product-sitemap.xml" not in site.got  # robots disallowed
    assert all(u.startswith("https://shop.example/") for u in site.got)
    assert P.SITEMAP_SEED_PATHS == ("/sitemap_index.xml", "/product-sitemap.xml", "/wp-sitemap-posts-product-1.xml", "/sitemap.xml")

def test_expanded_href_patterns_and_nav_text():
    for path in ("/product/widget", "/shop/widgets/blue-widget", "/store/p/nice-thing", "/shop/p/nice-thing",
                 "/product-page/widget", "/en/products/widget", "/en-us/products/widget", "/fr-ca/products/widget",
                 "/goods/widget", "/merch/hat", "/catalog/hats/beanie", "/detail/item-1", "/products/hat"):
        assert P.PRODUCT_HREF.search(path), path
    for path in ("/product-category/hats", "/catalog", "/merch", "/all-products", "/menu", "/order-online", "/buy"):
        assert P.CATEGORY_HREF.search(path), path
    for path in ("/shop", "/store", "/catalog", "/merch", "/all-products", "/menu", "/order-online", "/buy", "/collections/all"):
        assert P.SHOP_HREF.search(path), path
    assert not P.SHOP_HREF.search("/buy/extra-path")
    for text in ("Shop", "Shop All", "Shop now", "Store", "Products", "Catalog", "All Products", "Merch", "Gift Cards", "Order Online"):
        assert P.nav_text_is_shop(text), text
    assert not P.nav_text_is_shop("Sign in")
    links = P.collection_links([
        ("https://shop.example/about", "About"),
        ("https://shop.example/buy", "Buy"),
        ("https://shop.example/product-category/hats", "Hats"),
        ("https://evil.example/shop", "Shop"),
        ("https://shop.example/cart", "Cart"),
        ("https://shop.example/lookbook", "Shop All"),
    ], BASE)
    assert links[0] == "https://shop.example/buy"
    assert "https://shop.example/product-category/hats" in links
    assert "https://shop.example/lookbook" in links
    assert all("evil.example" not in u and not u.endswith("/cart") for u in links)

def test_price_text_and_js_cover_currency_codes_and_cards():
    assert P.price_text_hit("Hat USD 12")
    assert P.price_text_hit("€9")
    assert P.price_text_hit("from 5000 sats")
    assert P.price_text_hit("CAD 4.00")
    assert not P.price_text_hit("no price here")
    assert not P.price_text_hit("USD " + ("x" * 600))
    js = P.PRICE_LINKS_JS
    for token in ("USD", "EUR", "GBP", "CAD", "AUD", "BTC", "sats", "article", "data-product-id", "600"):
        assert token in js

def test_forbidden_guard_on_expanded_selectors():
    for lab in ("Place Order", "Pay Now", "Buy Now", "Complete Purchase", "Confirm", "Submit Order", "Sign In", "Register", "Pay $10"):
        assert P.FORBIDDEN.search(lab), lab
    for lab in ("Begin checkout", "Go to checkout", "Continue to checkout", "Secure checkout", "Proceed to purchase",
                "Add to cart", "View cart", "Check out"):
        assert not P.FORBIDDEN.search(lab), lab
    rx = P.ROLE_RX["checkout"]
    for lab in ("Begin checkout", "Go to checkout", "Continue to checkout", "Secure checkout", "Proceed to purchase", "Checkout"):
        assert rx.search(lab), lab
    for lab in ("Place Order", "Pay Now", "Sign In", "Buy Now", "Submit Order", "Confirm"):
        assert not rx.search(lab), lab
    blob = " ".join(P.ATC_SEL + P.CHECKOUT_SEL + P.DRAWER_CHECKOUT_SEL).lower()
    assert "add-to-cart" in blob and "data-testid*=checkout" in blob and "begin checkout" in blob
    for sel in P.ATC_SEL + P.CHECKOUT_SEL + P.DRAWER_CHECKOUT_SEL + P.DRAWER_VIEW_SEL:
        assert not re.search(r"(?i)place.?order|pay now|buy now|sign ?in|create account", sel), sel
    assert "/checkouts" in P.CHECKOUT_PATHS
    assert P.control_disabled({"disabled": True, "text": "Blue"})
    assert P.control_disabled({"aria-disabled": "true", "text": "M"})
    assert P.control_disabled({"class": "swatch sold-out", "text": "XL"})
    assert P.control_disabled({"text": "Buy now"})
    assert not P.control_disabled({"class": "swatch", "text": "Blue"})
    assert P.group_already_selected([{"aria-pressed": "true", "class": ""}])
    assert P.group_already_selected([{"class": "swatch active"}])
    assert not P.group_already_selected([{"class": "swatch", "aria-pressed": "false"}])

def test_landed_cost_amount_free_and_deferred():
    amt = P.landed_cost("Subtotal\nShipping: $4.50\nTotal")
    assert amt["ship"]["amount"] is True and amt["ship"]["calculated_later"] is False and "$4.50" in amt["ship"]["q"]
    free = P.landed_cost("You get free shipping on this order")
    assert free["ship"]["amount"] is True and free["ship"]["calculated_later"] is False
    later = P.landed_cost("Shipping calculated at next step")
    assert later["ship"]["amount"] is False and later["ship"]["calculated_later"] is True
    checkout = P.landed_cost("Delivery calculated at checkout")
    assert checkout["ship"]["calculated_later"] is True and checkout["ship"]["amount"] is False
    est = P.landed_cost("estimated shipping")
    assert est["ship"]["q"] and est["ship"]["amount"] is False
    assert "ship" not in P.landed_cost("no shipping line here")

def _probe(step, ship, key="landed_checkout", **extra):
    p = {"d": "shop.example", "ts": 1700000000, "step_reached": step, "path": [["home", "https://shop.example/"], [key.split("_", 1)[-1], "https://shop.example/checkout"]], key: {"ship": ship}}
    p.update(extra)
    return p

def test_derive_ship_pre_pay_tristate():
    ok, ev = C.derive_ship_pre_pay(_probe("checkout", {"q": "Shipping: $5", "amount": True, "calculated_later": False}))
    assert ok is True and ev["method"] == "checkout-probe" and ev["q"].startswith("Shipping") and ev["url"].startswith("https://")
    ok, ev = C.derive_ship_pre_pay(_probe("cart", {"q": "free shipping", "amount": True}, key="landed_cart"))
    assert ok is True and "free shipping" in ev["q"]
    ok, ev = C.derive_ship_pre_pay(_probe("payment_methods", {"q": "free shipping", "amount": True}, key="landed_final"))
    assert ok is True
    no, ev = C.derive_ship_pre_pay(_probe("checkout", {"q": "Shipping calculated at next step", "amount": False, "calculated_later": True}))
    assert no is False and ev["method"] == "checkout-probe" and "next step" in ev["q"]
    assert C.derive_ship_pre_pay(_probe("cart", {"q": "calculated at next step", "amount": False, "calculated_later": True}, key="landed_cart")) == (None, None)
    assert C.derive_ship_pre_pay(_probe("home", {"q": "Shipping: $5", "amount": True})) == (None, None)
    assert C.derive_ship_pre_pay({"step_reached": "checkout"}) == (None, None)
    assert C.derive_ship_pre_pay(None) == (None, None)

def test_merge_writes_pre_pay_and_does_not_overwrite_hand_ship():
    rec = {"d": "shop.example", "btc": None, "btc_any": False}
    probe = _probe("after_address", {"q": "Shipping: $4", "amount": True, "calculated_later": False})
    probe.update(ship_home_policy={"free_min_usd": 35, "q": "orders over $35", "method": "home-page-text", "url": "https://shop.example/"},
                 ship_ld=[{"rate": 6.5, "cur": "USD", "src": "https://shop.example/p/1", "method": "jsonld-shippingDetails"}])
    m = C.merge(rec, probe)
    assert m["ship"]["pre_pay"] is True
    assert m["ship"]["pre_pay_ev"]["method"] == "checkout-probe"
    assert m["ship"]["free_min_usd"] == 35
    assert m["ship"]["flat_usd"] == 6.5
    assert rec.get("ship") is None
    unknown = C.merge(rec, {"d": "shop.example", "ts": 1, "step_reached": "home", "btc_offered": "unknown"})
    assert "ship" not in unknown
    deferred = C.merge(rec, _probe("payment_methods", {"q": "shipping calculated at checkout", "amount": False, "calculated_later": True}))
    assert deferred["ship"]["pre_pay"] is False
    hand = {"d": "shop.example", "ship": {"pre_pay": True, "pre_pay_ev": {"method": "hand", "q": "curated"}, "free_min_usd": 99, "flat_usd": 1.5}}
    kept = C.merge(hand, _probe("checkout", {"q": "Shipping calculated at next step", "amount": False, "calculated_later": True},
                                ship_home_policy={"free_min_usd": 10, "q": "over $10", "method": "home-page-text"},
                                ship_ld=[{"rate": 20, "cur": "USD"}]))
    assert kept["ship"]["pre_pay"] is True
    assert kept["ship"]["free_min_usd"] == 99
    assert kept["ship"]["flat_usd"] == 1.5
    assert kept["ship"]["pre_pay_ev"]["method"] == "hand"

class _NavEl:
    def __init__(self, href, text="Cart"):
        self._href, self._text = href, text
    def is_visible(self):
        return True
    def inner_text(self, timeout=1000):
        return self._text
    def get_attribute(self, name):
        if name == "href": return self._href
        if name == "aria-label": return self._text
        return None

class _NavLoc:
    def __init__(self, els):
        self._els = els
    def count(self):
        return len(self._els)
    def nth(self, i):
        return self._els[i]

class _NavPage:
    def __init__(self, url, links=None, status_for=None, title_for=None):
        self.url = url
        self.links = links or {}
        self.status_for = status_for or {}
        self.title_for = title_for or {}
        self._title = "Product"
    def locator(self, sel):
        return _NavLoc(self.links.get(sel, []))
    def wait_for_load_state(self, *a, **k):
        return None
    def title(self):
        return self.title_for.get(self.url, self._title)
    def inner_text(self, sel="body"):
        return "1 item\nSubtotal $5"

class _NavSite:
    """Records robots checks and navigations. goto refuses a URL that was not just allowed."""
    def __init__(self, disallow=(), redirect=None):
        self.disallow = set(disallow)
        self.redirect = redirect or {}
        self.checked, self.gone = [], []
    def allowed(self, url):
        path = urlparse_path(url)
        ok = path not in self.disallow and url not in self.disallow
        self.checked.append((url, ok))
        return ok
    def goto(self, page, url):
        assert self.allowed(url), url
        self.gone.append(url)
        page.url = self.redirect.get(url, url)
        page._title = page.title_for.get(page.url, page.title_for.get(url, page._title))
        return page.status_for.get(url, page.status_for.get(page.url, 200))
    def shot(self, page, tag):
        return None
    def tick(self):
        pass

def urlparse_path(url):
    rest = url.split("://", 1)[-1]
    return "/" + rest.split("/", 1)[1] if "/" in rest else "/"

def test_disallowed_checkouts_does_not_skip_allowed_cart():
    """F1: Disallow: /checkouts/ (and /checkout) must not abort before an allowed /cart."""
    src = open(os.path.join(os.path.dirname(__file__), "..", "checkout_probe.py")).read()
    assert 'for p in ("/cart", "/checkout", "/checkouts/"):' not in src
    assert "robots disallows {p}" not in src
    assert "open_allowed_cart(" in src and "direct_checkout_fallback(" in src
    base = "https://shop.example"
    site = _NavSite(disallow={"/checkout", "/checkouts", "/checkouts/", "/bag", "/basket"})
    page = _NavPage(base + "/products/hat")
    res = {"path": []}
    opened = P.open_allowed_cart(site, page, base, res)
    assert opened == "cart"
    assert site.gone == [base + "/cart"]
    assert res["path"][0][0] == "cart"
    assert res.get("n") is None and res.get("robots_stop") is None
    assert all(urlparse_path(u) not in {"/checkout", "/checkouts", "/checkouts/"} for u in site.gone)

def test_disallowed_cart_and_checkout_does_not_skip_drawer_bag(monkeypatch):
    base = "https://shop.example"
    monkeypatch.setattr(P, "drawer_action", lambda site, page: ("view_cart", base + "/bag", "View bag"))
    site = _NavSite(disallow={"/cart", "/checkout", "/checkouts", "/checkouts/"})
    page = _NavPage(base + "/products/hat")
    res = {"path": []}
    opened = P.open_allowed_cart(site, page, base, res)
    assert opened == "cart"
    assert site.gone == [base + "/bag"]
    assert res["path"][0][0] == "drawer_cart"
    assert "robots disallows" not in (res.get("n") or "")

def test_drawer_checkout_not_blocked_by_disallowed_checkouts(monkeypatch):
    base = "https://shop.example"
    monkeypatch.setattr(P, "drawer_action", lambda site, page: ("checkout", "[class*=drawer i]", "Checkout"))
    site = _NavSite(disallow={"/cart", "/checkout", "/checkouts", "/checkouts/", "/bag", "/basket"})
    page = _NavPage(base + "/products/hat")
    res = {"path": []}
    opened = P.open_allowed_cart(site, page, base, res)
    # Disallowed /checkout must not abort before the drawer attempt. A click that never
    # lands and does not change the URL is not stamped checkout.
    assert site.gone == [] or all("/checkout" not in u for u in site.gone)
    assert opened != "checkout"
    assert res.get("step_reached") != "checkout"
    assert res.get("n") is None or "disallow" not in (res.get("n") or "").lower() or opened is None

def test_header_bag_used_when_cart_path_disallowed():
    base = "https://shop.example"
    page = _NavPage(base + "/products/hat", links={"a[href*='/bag']": [_NavEl("/bag", "Bag")]})
    site = _NavSite(disallow={"/cart", "/checkout", "/checkouts/"})
    res = {"path": []}
    opened = P.open_allowed_cart(site, page, base, res)
    assert opened == "cart"
    assert site.gone == [base + "/bag"]
    assert base + "/cart" not in site.gone

def test_direct_checkout_fallback_skips_allowed_misses():
    """F2: an allowed non-checkout miss must not stop the search before a later real checkout."""
    base = "https://shop.example"
    site = _NavSite(disallow={"/checkout"}, redirect={base + "/checkouts": base + "/pages/missing"})
    page = _NavPage(base + "/cart", status_for={
        base + "/checkouts": 200,
        base + "/finalizar-compra": 200,
    }, title_for={
        base + "/pages/missing": "Shop",
        base + "/finalizar-compra": "Checkout",
    })
    res = {"path": []}
    hit = P.direct_checkout_fallback(site, page, base, res)
    assert hit == ("direct", "/finalizar-compra")
    assert site.gone == [base + "/checkouts", base + "/finalizar-compra"]
    assert base + "/checkout" not in site.gone
    assert [row[0] for row in res["path"]] == ["checkout_direct", "checkout_direct"]

def test_direct_checkout_fallback_404_then_real_checkout():
    base = "https://shop.example"
    site = _NavSite()
    page = _NavPage(base + "/cart", status_for={
        base + "/checkout": 404,
        base + "/checkouts": 200,
    }, title_for={base + "/checkouts": "Guest checkout"})
    res = {"path": []}
    hit = P.direct_checkout_fallback(site, page, base, res)
    assert hit == ("direct", "/checkouts")
    assert site.gone == [base + "/checkout", base + "/checkouts"]
    assert "/checkout/" not in P.CHECKOUT_PATHS

def test_direct_checkout_fallback_stops_on_first_real_page():
    base = "https://shop.example"
    site = _NavSite()
    page = _NavPage(base + "/cart", status_for={base + "/checkout": 200}, title_for={base + "/checkout": "Sign in"})
    res = {"path": []}
    hit = P.direct_checkout_fallback(site, page, base, res)
    assert hit == ("direct", "/checkout")
    assert site.gone == [base + "/checkout"]

def test_negated_free_shipping_is_not_an_amount():
    """F3: negated free shipping must not set amount, and must not write ship.pre_pay True."""
    negated = (
        "no free shipping",
        "Free shipping not available",
        "free shipping unavailable",
        "doesn't offer free shipping",
        "does not offer free shipping",
        "without free shipping",
        "Free shipping is not available",
    )
    for phrase in negated:
        amount, later = P.ship_line_flags(phrase)
        assert amount is False, phrase
        assert later is False, phrase
        landed = P.landed_cost(phrase)
        assert landed.get("ship", {}).get("amount") is not True, phrase
        probe = {"d": "shop.example", "ts": 1, "step_reached": "checkout",
                 "path": [["checkout", "https://shop.example/checkout"]],
                 "landed_checkout": P.landed_cost(phrase)}
        pre, _ev = C.derive_ship_pre_pay(probe)
        assert pre is not True, phrase
        merged = C.merge({"d": "shop.example"}, probe)
        assert (merged.get("ship") or {}).get("pre_pay") is not True, phrase
    assert P.ship_line_flags("free shipping")[0] is True
    assert P.ship_line_flags("You get free shipping on this order")[0] is True
    assert P.landed_cost("You get free shipping on this order")["ship"]["amount"] is True
    assert P.ship_line_flags("Shipping: $4.50")[0] is True
    assert P.ship_line_flags("Delivery: $3")[0] is True
    assert P.landed_cost("Shipping: $4.50")["ship"]["amount"] is True
    assert P.landed_cost("Delivery: $3")["ship"]["amount"] is True
    both = P.landed_cost("no free shipping\nShipping: $4.50")
    assert both["ship"]["amount"] is True and "$4.50" in both["ship"]["q"]

def _merge_prepay(phrase):
    probe = {"d": "shop.example", "ts": 1, "step_reached": "checkout",
             "path": [["checkout", "https://shop.example/checkout"]],
             "landed_checkout": P.landed_cost(phrase)}
    pre, _ev = C.derive_ship_pre_pay(probe)
    merged = C.merge({"d": "shop.example"}, probe)
    return pre, (merged.get("ship") or {}).get("pre_pay"), probe["landed_checkout"]

def test_residual_negated_free_delivery_is_not_an_amount():
    """F1: judge the quote once. Negated free shipping/delivery is not amount, and not ship.pre_pay True."""
    negated = (
        "shipping is not free",
        "delivery is not free",
        "Delivery: not free",
        "delivery not free",
        "Delivery isn't free",
        "Standard delivery is not free",
        "excluding free shipping",
        "free shipping excluded",
    )
    for phrase in negated:
        amount, later = P.ship_line_flags(phrase)
        assert amount is False, phrase
        assert later is False, phrase
        pre, written, landed = _merge_prepay(phrase)
        assert "ship" in landed, phrase
        assert landed["ship"]["amount"] is False, phrase
        assert landed["ship"]["calculated_later"] is False, phrase
        assert phrase.lower() in landed["ship"]["q"].lower(), phrase
        assert pre is not True, phrase
        assert written is not True, phrase
    deferred = (
        "Shipping calculated at next step is not free",
        "Shipping is not free. Calculated at next step",
        "delivery is not free. Calculated at checkout",
    )
    for phrase in deferred:
        amount, later = P.ship_line_flags(phrase)
        assert amount is False, phrase
        assert later is True, phrase
        pre, written, landed = _merge_prepay(phrase)
        assert landed["ship"]["amount"] is False, phrase
        assert landed["ship"]["calculated_later"] is True, phrase
        assert pre is False, phrase
        assert written is False, phrase
    positives = (
        "free shipping",
        "Shipping: $4.50",
        "Delivery: $3",
        "no minimum for free shipping",
    )
    for phrase in positives:
        amount, later = P.ship_line_flags(phrase)
        assert amount is True, phrase
        assert later is False, phrase
        pre, written, landed = _merge_prepay(phrase)
        assert landed["ship"]["amount"] is True, phrase
        assert pre is True, phrase
        assert written is True, phrase

def test_ship_cli_records_and_only(tmp_path):
    a = ship.parse_args(["--records", "data/records.ndjson", "--only", "a.com,b.com", "--out", "out/ship.jsonl"])
    assert a.records == "data/records.ndjson" and a.only == "a.com,b.com" and a.out == "out/ship.jsonl"
    assert ship.parse_args([]).out == "out/shipping.jsonl"
    rows = [
        {"d": "a.com", "status": "crawled", "tos": "ok", "base": "https://a.com/"},
        {"d": "b.com", "status": "blocked-tos", "tos": "bans-automation"},
        {"d": "c.com", "status": "crawled"},
        {"content": json.dumps({"d": "d.com", "status": "crawled", "tos": "ok"})},
    ]
    path = tmp_path / "records.ndjson"
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    bases = ship.select_domains(str(path), only="a.com,b.com,c.com,d.com")
    assert set(bases) == {"a.com", "c.com", "d.com"}
    assert bases["a.com"] == "https://a.com/"
    assert bases["c.com"] == "https://c.com/"
    assert "b.com" not in ship.select_domains(str(path))
