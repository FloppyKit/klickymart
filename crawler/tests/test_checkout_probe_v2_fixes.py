"""Offline coverage for GO-KM-PROBE-V2-FIXES. No live network."""
import json, os, sys, time
from urllib.parse import urlparse
import urllib.robotparser
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import checkout_probe as P
import checkout_parse as C
import crawl

BASE = "https://shop.example"


def test_jsonld_rejects_homepage_archives_and_info_pages():
    html = """<html><head>
    <script type="application/ld+json">{"@type":"ItemList","itemListElement":[
      {"@type":"ListItem","url":"https://keyst.one/"},
      {"@type":"ListItem","url":"https://shop.example/shop/"},
      {"@type":"ListItem","url":"https://shop.example/signup"},
      {"@type":"ListItem","url":"https://shop.example/pricing"},
      {"@type":"ListItem","url":"https://shop.example/delivery-policy"},
      {"@type":"Product","url":"https://shop.example/products/real-hat"}
    ]}</script></head></html>"""
    urls = P.jsonld_product_urls(html, BASE)
    assert urls == ["https://shop.example/products/real-hat"]
    for bad in ("/", "/shop/", "/signup", "/pricing", "/delivery-policy", ""):
        assert P.is_non_product_path(bad)


def test_sitemap_skips_archives_and_blog_even_from_product_sitemap():
    xml = """<urlset>
      <loc>https://shop.example/shop/</loc>
      <loc>https://shop.example/store/</loc>
      <loc>https://shop.example/tienda/</loc>
      <loc>https://shop.example/blog/product/1/</loc>
      <loc>https://shop.example/products/kept-hat</loc>
      <loc>https://shop.example/custom-widget</loc>
    </urlset>"""
    leaves = P.sitemap_leaf_urls(xml, BASE, from_product_sitemap=True)
    assert "https://shop.example/products/kept-hat" in leaves
    assert "https://shop.example/custom-widget" in leaves
    paths = [urlparse(u).path for u in leaves]
    assert "/products/kept-hat" in paths and "/custom-widget" in paths
    assert all(not p.rstrip("/").endswith(("/shop", "/store", "/tienda")) for p in paths)
    assert all("/blog/" not in p for p in paths)


class _Resp:
    def __init__(self, text="", ok=True, payload=None):
        self._t, self.ok, self._p = text, ok, payload
    def text(self):
        return self._t
    def json(self):
        return self._p or {}


class _FetchSite:
    def __init__(self, pages):
        self.pages, self.ctx, self.request = pages, self, self
    def allowed(self, url):
        return True
    def tick(self):
        pass
    def get(self, url, timeout=20000):
        return _Resp(self.pages.get(url, ""), ok=url in self.pages)


def test_sitemap_products_drops_shop_archive_from_product_sitemap():
    pages = {
        "https://shop.example/product-sitemap.xml":
            "<urlset><loc>https://shop.example/shop/</loc><loc>https://shop.example/products/hat</loc></urlset>"
    }
    site = _FetchSite(pages)
    urls = P.sitemap_products(site, BASE, robots_text="Sitemap: https://shop.example/product-sitemap.xml\n")
    assert urls == ["https://shop.example/products/hat"]


def test_probe_tries_three_sitemap_candidates(monkeypatch, tmp_path):
    products = [f"https://www.shop.example/products/p{i}" for i in (1, 2, 3)]
    gotos, clicks = [], []
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)
    monkeypatch.setattr(P, "shopify_cheapest_candidates", lambda *a, **k: [])
    monkeypatch.setattr(P, "sitemap_products", lambda *a, **k: products)
    monkeypatch.setattr(crawl, "detect_wall", lambda *a, **k: None)
    def load_robots(ctx, base):
        rp = urllib.robotparser.RobotFileParser()
        rp.parse(["User-agent: *", "Allow: /"])
        return rp, {"status": 200}
    monkeypatch.setattr(crawl, "load_robots", load_robots)
    monkeypatch.setattr(P, "open_allowed_cart", lambda *a, **k: "disallowed")

    class Page:
        def __init__(self):
            self.url = ""
        def goto(self, url, timeout=None, wait_until=None):
            gotos.append(url); self.url = url
            return type("R", (), {"status": 200})()
        def wait_for_load_state(self, *a, **k):
            return None
        def title(self):
            return "Shop"
        def content(self):
            return "<html></html>"
        def inner_text(self, sel="body"):
            return ""
        def eval_on_selector_all(self, sel, js):
            return []
        def evaluate(self, js):
            return []
        def query_selector_all(self, sel):
            return []
        def query_selector(self, sel):
            return None
        def screenshot(self, path, full_page=True):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "wb").write(b"png")

    class Ctx:
        def __init__(self):
            self.page = Page()
        def new_page(self):
            return self.page
        def close(self):
            pass
        def route(self, pattern, handler):
            return None

    class Browser:
        def new_context(self, **k):
            self.ctx = Ctx(); return self.ctx

    def safe_click(site, page, sels):
        clicks.append(page.url)
        if page.url.endswith("/p3"):
            return ("button", "Add to cart")
        return None
    monkeypatch.setattr(P, "safe_click", safe_click)
    monkeypatch.setattr(P, "role_click", lambda *a, **k: None)
    res = P.probe(Browser(), "shop.example", {}, str(tmp_path))
    assert clicks == products
    assert products == [u for u in gotos if "/products/" in u]
    assert res.get("n") != "no add-to-cart button (or out of stock)"
    assert "error" not in (res.get("n") or "")


def test_product_failure_shot_before_quick_add_home(monkeypatch, tmp_path):
    shots = []
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)
    monkeypatch.setattr(P, "shopify_cheapest_candidates", lambda *a, **k: [])
    monkeypatch.setattr(P, "sitemap_products", lambda *a, **k: ["https://www.shop.example/products/only"])
    monkeypatch.setattr(crawl, "detect_wall", lambda *a, **k: None)
    def load_robots(ctx, base):
        rp = urllib.robotparser.RobotFileParser(); rp.parse(["User-agent: *", "Allow: /"])
        return rp, {"status": 200}
    monkeypatch.setattr(crawl, "load_robots", load_robots)
    monkeypatch.setattr(P, "safe_click", lambda *a, **k: None)
    monkeypatch.setattr(P, "role_click", lambda *a, **k: None)

    class Page:
        def __init__(self):
            self.url = ""
            self.gotos = []
        def goto(self, url, timeout=None, wait_until=None):
            self.gotos.append(url); self.url = url
            return type("R", (), {"status": 200})()
        def wait_for_load_state(self, *a, **k):
            return None
        def title(self):
            return "Product"
        def content(self):
            return "<html></html>"
        def inner_text(self, sel="body"):
            return ""
        def eval_on_selector_all(self, sel, js):
            return []
        def evaluate(self, js):
            return []
        def query_selector_all(self, sel):
            return []
        def query_selector(self, sel):
            return None
        def screenshot(self, path, full_page=True):
            shots.append((os.path.basename(path), self.url))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "wb").write(b"png")

    class Browser:
        def new_context(self, **k):
            self.ctx = type("C", (), {"page": Page(), "new_page": lambda s: s.page, "close": lambda s: None, "route": lambda s, *a: None})()
            return self.ctx
    res = P.probe(Browser(), "shop.example", {}, str(tmp_path))
    assert res["n"].startswith("no add-to-cart")
    assert shots and shots[0][0].endswith("_product.png")
    assert shots[0][1].endswith("/products/only")
    assert res["shot"] and res["shot"].endswith("_product.png")


def test_is_addon_and_shopify_cheapest_candidates():
    assert P.is_addon_product("route-shipping-protection", "Route Package Protection")
    assert P.is_addon_product("navidium-shipping", "Shipping Protection")
    assert P.is_addon_product("gift-wrap", "Gift Wrap")
    assert P.is_addon_product("driver-tip", "Tip")
    assert not P.is_addon_product("blue-mug", "Blue Mug")
    payload = {"products": [
        {"handle": "routeins", "title": "Route", "variants": [{"id": 1, "price": "0.98", "available": True}]},
        {"handle": "oos", "title": "Gone", "variants": [{"id": 2, "price": "1.00", "available": False}]},
        {"handle": "tee", "title": "Tee", "variants": [{"id": 3, "price": "5.00", "available": True}, {"id": 4, "price": "9.00", "available": True}]},
        {"handle": "mug", "title": "Mug", "variants": [{"id": 5, "price": "8.00", "available": True}]},
        {"handle": "hat", "title": "Hat", "variants": [{"id": 6, "price": "12.00", "available": True}]},
        {"handle": "freebie", "title": "Free", "variants": [{"id": 7, "price": "0", "available": True}]},
    ]}
    site = _FetchSite({})
    site.get = lambda url, timeout=20000: _Resp(ok=True, payload=payload)
    cands = P.shopify_cheapest_candidates(site, BASE, limit=3)
    assert cands == [
        f"{BASE}/products/tee?variant=3",
        f"{BASE}/products/mug?variant=5",
        f"{BASE}/products/hat?variant=6",
    ]
    assert P.shopify_cheapest(site, BASE) == cands[0]
    assert "routeins" not in " ".join(cands)


def test_price_links_reject_chrome_and_info_paths():
    js = P.PRICE_LINKS_JS
    assert P.PRICE_CHROME_SEL in js
    assert "a.closest" in js
    assert json.dumps(P.PRICE_BAD_PATH_SRC) in js
    for path in ("/", "/about", "/about/team", "/terms-of-service", "/pricing", "/contact", "/shop/", "/shop", "/store", "/collections/"):
        assert P.price_path_rejected(path), path
    assert not P.price_path_rejected("/products/hat")
    assert not P.price_path_rejected("/shop/widget")
    class Page:
        def evaluate(self, js):
            return [
                "https://shop.example/about",
                "https://shop.example/terms-of-service",
                "https://shop.example/pricing",
                "https://shop.example/contact",
                "https://shop.example/shop/",
                "https://shop.example/misc/priced",
                "https://shop.example/products/hat",
            ]
    got = P.price_links(Page())
    assert got[0].endswith("/products/hat")
    assert all(not P.price_path_rejected(urlparse(u).path) for u in got)
    assert not any(u.endswith("/about") or "terms-of-service" in u or u.endswith("/pricing") or u.endswith("/contact") or u.rstrip("/").endswith("/shop") for u in got)


def test_shop_subdomain_and_robots_before_hop(monkeypatch, tmp_path):
    assert P.is_shop_subdomain("https://store.blockstream.com/shop", "https://blockstream.com")
    assert P.is_shop_subdomain("https://shop.blockstream.com/", "blockstream.com")
    assert not P.is_shop_subdomain("https://evil.com/shop", "https://blockstream.com")
    assert not P.is_shop_subdomain("https://store.other.com/shop", "https://blockstream.com")
    assert not P.is_shop_subdomain("https://www.blockstream.com/", "https://blockstream.com")
    links = P.collection_links([
        ("https://store.blockstream.com/shop", "Shop"),
        ("https://evil.com/shop", "Shop"),
        ("https://store.other.com/shop", "Shop"),
    ], "https://blockstream.com")
    assert links == ["https://store.blockstream.com/shop"]
    events = []
    def load_robots(ctx, base):
        events.append(("robots", base))
        rp = urllib.robotparser.RobotFileParser()
        if "store.blockstream.com" in base:
            rp.parse(["User-agent: *", "Disallow: /secret", "Allow: /"])
        else:
            rp.parse(["User-agent: *", "Allow: /"])
        return rp, {"status": 200}
    monkeypatch.setattr(crawl, "load_robots", load_robots)
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)

    class Site:
        def __init__(self):
            self.ctx = object()
            self.rp = urllib.robotparser.RobotFileParser(); self.rp.parse(["User-agent: *", "Allow: /"])
            self._robots_host = "blockstream.com"
            self.loads = 1
        def allowed(self, url):
            return self.rp.can_fetch(crawl.UA_TOKEN, url)
        def tick(self):
            events.append(("tick",))
    site = Site()
    assert P.prepare_host_robots(site, "https://store.blockstream.com/shop") is True
    assert events[0] == ("tick",) and events[1] == ("robots", "https://store.blockstream.com")
    assert P.prepare_host_robots(site, "https://store.blockstream.com/secret") is False
    assert site.allowed("https://store.blockstream.com/shop") is True
    denied = Site()
    assert P.prepare_host_robots(denied, "https://store.blockstream.com/secret") is False
    assert denied._robots_host == "blockstream.com"
    assert denied.allowed("https://blockstream.com/cart") is True

    gotos = []
    class Page:
        def __init__(self):
            self.url = "https://www.blockstream.com/"
        def goto(self, url, timeout=None, wait_until=None):
            gotos.append(url); events.append(("goto", url)); self.url = url
            return type("R", (), {"status": 200})()
        def wait_for_load_state(self, *a, **k):
            return None
        def title(self):
            return "Store"
        def content(self):
            return "<html></html>"
        def inner_text(self, sel="body"):
            return "1 item"
        def eval_on_selector_all(self, sel, js):
            if "store.blockstream.com" in self.url and self.url.rstrip("/").endswith("/shop"):
                return ["https://store.blockstream.com/products/hat"]
            if "innerText" in (js or ""):
                return [["https://store.blockstream.com/shop", "Shop"]]
            return ["https://store.blockstream.com/shop"]
        def evaluate(self, js):
            return []
        def query_selector_all(self, sel):
            return []
        def query_selector(self, sel):
            return None
        def screenshot(self, path, full_page=True):
            return None
    class Browser:
        def new_context(self, **k):
            self.ctx = type("C", (), {"page": Page(), "new_page": lambda s: s.page, "close": lambda s: None, "route": lambda s, *a: None})()
            return self.ctx
    monkeypatch.setattr(P, "shopify_cheapest_candidates", lambda *a, **k: [])
    monkeypatch.setattr(P, "sitemap_products", lambda *a, **k: [])
    monkeypatch.setattr(crawl, "detect_wall", lambda *a, **k: None)
    monkeypatch.setattr(P, "open_allowed_cart", lambda *a, **k: "disallowed")
    monkeypatch.setattr(P, "safe_click", lambda site, page, sels: ("button", "Add to cart") if "/products/" in page.url else None)
    monkeypatch.setattr(P, "role_click", lambda *a, **k: None)
    events.clear()
    res = P.probe(Browser(), "blockstream.com", {}, str(tmp_path))
    assert events.index(("robots", "https://store.blockstream.com")) < events.index(("goto", "https://store.blockstream.com/shop"))
    assert "error" not in (res.get("n") or "")

    events.clear(); gotos.clear()
    def load_deny(ctx, base):
        events.append(("robots", base))
        rp = urllib.robotparser.RobotFileParser()
        rp.parse(["User-agent: *", "Disallow: /"] if "store.blockstream.com" in base else ["User-agent: *", "Allow: /"])
        return rp, {"status": 200}
    monkeypatch.setattr(crawl, "load_robots", load_deny)
    res = P.probe(Browser(), "blockstream.com", {}, str(tmp_path))
    assert "https://store.blockstream.com/shop" not in gotos
    assert ("robots", "https://store.blockstream.com") in events


def test_control_disabled_spaced_stock_and_class_tokens():
    assert P.control_disabled({"text": "Out of stock"})
    assert P.control_disabled({"text": "Sold out"})
    assert P.control_disabled({"text": "Unavailable"})
    assert P.control_disabled({"class": "btn is-disabled", "text": "Add to cart"})
    assert P.control_disabled({"class": "btn disabled", "text": "Add"})
    assert P.control_disabled({"class": "swatch sold-out", "text": "XL"})
    assert not P.control_disabled({"class": "btn primary", "text": "Add to cart"})
    assert not P.control_disabled({"class": "swatch", "text": "Blue"})
    assert not P.control_disabled({"class": "btn-enabled", "text": "Available"})


def test_choose_variants_select_one_skips_out_of_stock():
    class Sel:
        def __init__(self):
            self.chosen = None
        def eval_on_selector_all(self, sel, js):
            return [
                {"value": "ph", "text": "Select one", "selected": True},
                {"value": "oos", "text": "Red - Out of stock", "selected": False},
                {"value": "blue", "text": "Blue", "selected": False},
            ]
        def evaluate(self, js):
            return "ph"
        def select_option(self, value=None, label=None):
            self.chosen = value
    sel = Sel()
    class Page:
        def query_selector_all(self, sel_s):
            if "select" in sel_s:
                return [sel]
            return []
        def query_selector(self, sel_s):
            return None
    assert P.choose_variants(Page()) == ["select"]
    assert sel.chosen == "blue"


class _El:
    def __init__(self, text="", href=None, attrs=None, visible=True):
        self.text, self.href, self.attrs, self.visible = text, href, attrs or {}, visible
        self.clicked = False
    def is_visible(self):
        return self.visible
    def is_enabled(self):
        return True
    def inner_text(self, timeout=1000):
        return self.text
    def get_attribute(self, name):
        if name == "href":
            return self.href
        return self.attrs.get(name)
    def evaluate(self, js):
        return False
    def scroll_into_view_if_needed(self, timeout=3000):
        return None
    def click(self, timeout=10000):
        self.clicked = True
        return None


class _Loc:
    def __init__(self, els):
        self.els = els
    def count(self):
        return len(self.els)
    def nth(self, i):
        return self.els[i]


def test_header_cart_button_opens_dialog_without_cart_404(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)
    button = _El("CART 1")
    checkout = _El("Checkout")
    gone = []
    class Page:
        def __init__(self):
            self.url = "https://shop.example/products/hat"
            self.opened = False
        def wait_for_load_state(self, *a, **k):
            return None
        def locator(self, sel):
            if self.opened and "role=dialog" in sel and "Checkout" in sel:
                return _Loc([checkout])
            return _Loc([])
        def query_selector_all(self, sel):
            if "button" in sel and not self.opened:
                return [button]
            return []
        def title(self):
            return "Cart"
    class Site:
        def allowed(self, url):
            return True
        def tick(self):
            return None
        def goto(self, page, url):
            gone.append(url)
            page.url = url
            return 404
        def shot(self, page, tag):
            return None
    page = Page()
    real_click = button.click
    def click(timeout=10000):
        real_click(timeout=timeout)
        page.opened = True
    button.click = click
    res = {"path": []}
    opened = P.open_allowed_cart(Site(), page, "https://shop.example", res)
    assert button.clicked and checkout.clicked
    # URL never left the product page and fields could not be queried: not a checkout.
    assert opened != "checkout"
    assert res.get("step_reached") != "checkout"
    assert res.get("stuck_drawer")


def test_cart_http_404_does_not_set_cart_step():
    class Page:
        def __init__(self):
            self.url = "https://shop.example/products/hat"
        def wait_for_load_state(self, *a, **k):
            return None
        def locator(self, sel):
            return _Loc([])
        def query_selector_all(self, sel):
            return []
    class Site:
        def allowed(self, url):
            return True
        def tick(self):
            return None
        def goto(self, page, url):
            page.url = url
            return 404
        def shot(self, page, tag):
            return None
    res = {"path": [], "step_reached": "added_to_cart"}
    opened = P.open_allowed_cart(Site(), Page(), "https://shop.example", res)
    assert opened == "http_error"
    assert res["cart_http"] == 404
    assert res["step_reached"] != "cart"
    assert P.mark_cart_step(res, opened) is False
    assert res["step_reached"] != "cart"


def test_tick_cart_terms_checks_terms_not_newsletter():
    class Box:
        def __init__(self, blob, checked=False):
            self.blob, self.checked, self.did = blob, checked, False
        def evaluate(self, js):
            if "checked" in js:
                return self.checked
            return self.blob
        def check(self, timeout=3000):
            self.did = True
            self.checked = True
    terms = Box("I agree with Terms & Conditions")
    news = Box("Subscribe to our newsletter")
    acct = Box("Create an account and register")
    class Page:
        def query_selector_all(self, sel):
            return [news, acct, terms]
    assert P.tick_cart_terms(Page()) is True
    assert terms.did and not news.did and not acct.did


def test_checkout_transition_blocks_cart_bitcoin_false_positive():
    class Page:
        def __init__(self):
            self.url = "https://cryptotag.io/cart/"
        def inner_text(self, sel="body"):
            return "Hodl Light Bitcoin\nSubtotal $99\nCheck out"
        def eval_on_selector_all(self, sel, js):
            return []
    page = Page()
    body = page.inner_text("body")
    assert any(m["c"] == "btc" for m in C.find_methods(body))
    assert P.checkout_transition_ok(page, body) is False
    res = {"step_reached": "cart", "methods": [], "btc_offered": "unknown", "cart_methods": [{"c": "pp", "ev": "PayPal"}]}
    assert P.note_checkout_click(res, page, body) is False
    assert res["step_reached"] == "cart"
    assert res["btc_offered"] == "unknown"
    assert res["methods"] == []
    assert res["cart_methods"][0]["c"] == "pp"


def test_method_rx_bank_cod_card_express():
    bank = [m["c"] for m in C.find_methods("Direct bank transfer")]
    assert bank == ["bank"]
    assert [m["c"] for m in C.find_methods("Cash on delivery")] == ["cod"]
    codes = [m["c"] for m in C.find_methods("TARJETA | BIZUM | GOOGLE PAY")]
    assert codes == ["card", "gpay", "bank"] or set(codes) == {"card", "gpay", "bank"}
    assert [m["c"] for m in C.find_methods("Amazon Pay")] == ["amzpay"]
    assert [m["c"] for m in C.find_methods("Venmo")] == ["venmo"]


def test_payment_container_promotes_one_method_body_still_needs_two():
    res = {"methods": [{"c": "bank", "ev": "Direct bank transfer"}], "pay_text_src": "payment-container"}
    assert P.promote_payment_methods(res, "Billing\nDirect bank transfer", ["address1 Street"])
    assert res["step_reached"] == "payment_methods" and res["pm_visible"] == "yes"
    body = {"methods": [{"c": "card", "ev": "card"}], "pay_text_src": "body"}
    assert not P.promote_payment_methods(body, "Payment method\ncard", ["email"])
    assert body.get("step_reached") != "payment_methods"
    both = {"methods": [{"c": "card", "ev": "card"}, {"c": "pp", "ev": "PayPal"}], "pay_text_src": "body"}
    assert P.promote_payment_methods(both, "Payment method\nPay with card or PayPal", ["email"])
    assert both["pm_visible"] == "yes"
    rec = C.merge({"d": "shop.example"}, {"d": "shop.example", "ts": 1, "step_reached": "payment_methods", "pm_visible": "yes",
                                          "btc_offered": "no", "methods": [{"c": "bank"}], "shot": None})
    assert rec["pay_checkout"] == ["bank"]


def test_express_cart_methods_do_not_pollute_pay_checkout():
    shop = _El(text="Shop Pay", attrs={"aria-label": "Shop Pay"})
    paypal = _El(attrs={"src": "https://www.paypal.com/sdk/js", "title": "PayPal"})
    apple = _El(attrs={"aria-label": "Apple Pay"})
    google = _El(attrs={"aria-label": "Google Pay"})
    amz = _El(attrs={"aria-label": "Amazon Pay"})
    mapping = {
        "button[aria-label*='Shop Pay' i]": [shop],
        "iframe[src*='paypal']": [paypal],
        "[aria-label*='Apple Pay' i]": [apple],
        "[aria-label*='Google Pay' i]": [google],
        "[aria-label*='Amazon Pay' i]": [amz],
    }
    class Page:
        def __init__(self):
            self.url = "https://shop.example/cart"
        def locator(self, sel):
            return _Loc(mapping.get(sel, []))
        def inner_text(self, sel="body"):
            return "Hodl Light Bitcoin"
    methods = P.extract_cart_express_methods(Page())
    codes = {m["c"] for m in methods}
    assert {"spay", "pp", "apay", "gpay", "amzpay"} <= codes
    assert "btc" not in codes
    assert all("Hodl" not in (m.get("ev") or "") for m in methods)
    probe = {"d": "shop.example", "ts": 1, "step_reached": "checkout_disallowed", "pm_visible": None,
             "btc_offered": "unknown", "methods": [], "cart_methods": methods, "shot": None,
             "landed_cart": {"ship": {"q": "Shipping: $4", "amount": True}}}
    merged = C.merge({"d": "shop.example"}, probe)
    assert merged["checkout_probe"]["cart_methods"] == methods
    assert "pay_checkout" not in merged
    assert probe["landed_cart"]["ship"]["amount"] is True


def test_load_local_cfg_and_state_country_redaction(tmp_path, monkeypatch):
    cfg_path = tmp_path / "chi.json"
    cfg_path.write_text(json.dumps({"address": {"line1": "1 Probe Test Lane", "city": "Chicago", "state": "IL", "zip": "60601", "country": "US"}}))
    monkeypatch.setenv("KM_PROBE_LOCAL_CFG", str(cfg_path))
    cfg = P.load_local_cfg()
    assert cfg["address"]["city"] == "Chicago" and cfg["address"]["state"] == "IL"
    other = tmp_path / "other.json"
    other.write_text(json.dumps({"name": "Other"}))
    assert P.load_local_cfg(str(other))["name"] == "Other"
    monkeypatch.setenv("KM_PROBE_LOCAL_CFG", "")
    assert P.load_local_cfg(str(tmp_path / "missing.json")) == {}
    assert "IL" in P.select_fill_values("addr:state", "Illinois")
    assert "Illinois" in P.select_fill_values("addr:state", "IL")
    assert "US" in P.select_fill_values("addr:country", "United States")
    assert "United States" in P.select_fill_values("addr:country", "US")
    assert len(P.US_STATE_NAMES) >= 51

    class Sel:
        def __init__(self, attrs, accept):
            self.attrs, self.accept, self.chosen = attrs, set(accept), None
        def get_attribute(self, name):
            return self.attrs.get(name)
        def evaluate(self, js):
            return "SELECT" if "tagName" in js else ""
        def select_option(self, label=None, value=None):
            v = label if label is not None else value
            if v not in self.accept:
                raise RuntimeError(v)
            self.chosen = v
    class Inp:
        def __init__(self):
            self.filled = None
        def get_attribute(self, name):
            return {"name": "address1", "type": "text"}.get(name)
        def evaluate(self, js):
            return "INPUT"
        def fill(self, val):
            self.filled = val
    state = Sel({"name": "zone", "id": "", "autocomplete": "", "placeholder": "", "aria-label": "State"}, {"Illinois"})
    country = Sel({"name": "countryCode", "id": "", "autocomplete": "", "placeholder": "", "aria-label": "Country"}, {"US"})
    street = Inp()
    class Page:
        def query_selector_all(self, sel):
            return [street, state, country]
    plan = P.contact_plan(["address1", "zone State", "countryCode Country"], "shop.example", cfg)
    done = P.fill_contact(Page(), plan)
    assert state.chosen == "Illinois"
    assert country.chosen == "US"
    assert street.filled == "1 Probe Test Lane"
    assert {d["value"] for d in done if d["kind"].startswith("addr:")} == {"<address>"}
    blob = json.dumps(done)
    assert "1 Probe Test Lane" not in blob
    assert "60601" not in blob
    assert "<address>" in blob


def test_detect_wall_short_access_denied_not_normal_pages():
    class Page:
        def __init__(self, text):
            self.text = text
        def inner_text(self, sel="body"):
            return self.text
        def query_selector(self, sel):
            return None
    short = "Access Denied"
    assert crawl.detect_wall(Page(short), 200, "Cafe Britt", "<html>Access Denied</html>") == "ak"
    assert crawl.detect_wall(Page("you don't have permission to access this server"), 200, "Shop", "<html></html>") == "ak"
    long = ("Welcome to the shop. " * 40) + " access denied is mentioned in a review quote"
    assert len(long) >= 500
    assert crawl.detect_wall(Page(long), 200, "Welcome", "<html>" + long + "</html>") is None
    assert crawl.detect_wall(Page("Hats from $12"), 200, "Shop", "<html>hats</html>") is None


def test_safety_rails_still_present():
    src = open(os.path.join(os.path.dirname(__file__), "..", "checkout_probe.py")).read()
    assert "order_guard.install(ctx)" in src
    assert src.count(".fill(") == 1
    assert 'get("tos") == "bans-automation"' in src
    assert P.MAX_LOADS == 24 and P.SPACING >= 2
    assert "prepare_host_robots" in src
    assert "/checkouts" in P.CHECKOUT_PATHS
    for lab in ("Place Order", "Pay Now", "Buy Now", "Sign In", "Create Account"):
        assert P.FORBIDDEN.search(lab)
