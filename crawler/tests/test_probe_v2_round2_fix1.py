"""Behavioral coverage for GO-KM-PROBE-V2-ROUND2 fix round 1. No live network."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest
import crawl
import order_guard
import checkout_probe as P

BASE = "https://shop.example"


class _El:
    def __init__(self, text="", href=None, attrs=None, chrome=False):
        self.text, self.href, self.attrs = text, href, attrs or {}
        self.chrome = chrome
        self.clicked = False
    def is_visible(self):
        return True
    def is_enabled(self):
        return True
    def inner_text(self, timeout=1000):
        return self.text
    def get_attribute(self, name):
        if name == "href":
            return self.href
        return self.attrs.get(name)
    def evaluate(self, js):
        if "footer" in (js or "") or "contentinfo" in (js or ""):
            return self.chrome
        return False
    def scroll_into_view_if_needed(self, timeout=3000):
        return None
    def click(self, timeout=10000):
        self.clicked = True


class _Loc:
    def __init__(self, els):
        self.els = els
    def count(self):
        return len(self.els)
    def nth(self, i):
        return self.els[i]


class _Page:
    def __init__(self, url, links=None, html="", lang="", title="Shop", body="1 item"):
        self.url = url
        self.links = links or {}
        self.html = html
        self.lang = lang
        self._title = title
        self.body = body
        self.reads = []
        self.fields = []
    def locator(self, sel):
        return _Loc(self.links.get(sel, []))
    def wait_for_load_state(self, *a, **k):
        return None
    def wait_for_selector(self, *a, **k):
        return None
    def wait_for_response(self, *a, **k):
        return None
    def content(self):
        self._read("content")
        return self.html
    def evaluate(self, js):
        return self.lang
    def title(self):
        self._read("title")
        return self._title
    def inner_text(self, sel="body"):
        self._read("text")
        return self.body
    def eval_on_selector_all(self, sel, js):
        self._read("eval")
        if "payment" in (sel or "") or "footer" in (js or ""):
            return []
        return list(self.fields)
    def query_selector(self, sel):
        return None
    def query_selector_all(self, sel):
        return []
    def _read(self, kind):
        self.reads.append((kind, self.url))
        if "/checkouts/" in (self.url or "") or "/cassa" in (self.url or ""):
            raise AssertionError("read robots-disallowed checkout: %s %s" % (kind, self.url))


class _Site:
    def __init__(self, status=None, disallow=(), redirect=None):
        self.status = status or {}
        self.disallow = set(disallow)
        self.redirect = redirect or {}
        self.gone, self.checked = [], []
        self.d = "shop.example"
    def allowed(self, url):
        path = P._path_only(url)
        ok = path not in self.disallow and url not in self.disallow and "/checkouts/" not in (url or "")
        self.checked.append((url, ok))
        return ok
    def tick(self):
        return None
    def goto(self, page, url):
        assert self.allowed(url), url
        self.gone.append(url)
        page.url = self.redirect.get(url, url)
        return self.status.get(url, self.status.get(P._path_only(url), 200))
    def shot(self, page, tag):
        return None


def test_rfc9309_matcher_shopify_woo_end_anchor_and_tie():
    crawl.robots_matcher_self_test()
    shopify = "User-agent: *\nAllow: /\nDisallow: /cart/\nDisallow: /checkout\nDisallow: /checkouts/\n"
    rp = crawl.Rfc9309Robots(); rp.parse(shopify.splitlines())
    assert rp.can_fetch("FloppyKitMapBot", BASE + "/products/hat")
    assert not rp.can_fetch("KlickyMartBot", BASE + "/checkout")
    assert not rp.can_fetch("KlickyMartBot", BASE + "/checkouts/cn/secret")
    assert not rp.can_fetch("FloppyKitMapBot", BASE + "/cart/")
    woo = crawl.Rfc9309Robots(); woo.parse(["User-agent: *", "Disallow: /*add-to-cart=*"])
    assert not woo.can_fetch("FloppyKitMapBot", BASE + "/?add-to-cart=12")
    assert woo.can_fetch("FloppyKitMapBot", BASE + "/product/hat")
    end = crawl.Rfc9309Robots(); end.parse(["User-agent: *", "Allow: /", "Disallow: /checkout$"])
    assert not end.can_fetch("KlickyMartBot", BASE + "/checkout")
    assert end.can_fetch("KlickyMartBot", BASE + "/checkout/")
    tie = crawl.Rfc9309Robots(); tie.parse(["User-agent: *", "Disallow: /foo", "Allow: /foo"])
    assert tie.can_fetch("FloppyKitMapBot", BASE + "/foo")
    groups = "User-agent: KlickyMartBot\nAllow: /\nDisallow: /private\n\nUser-agent: *\nDisallow: /\n"
    gp = crawl.Rfc9309Robots(); gp.parse(groups.splitlines())
    assert gp.can_fetch("KlickyMartBot", BASE + "/")
    assert not gp.can_fetch("*", BASE + "/")
    assert not gp.can_fetch("FloppyKitMapBot", BASE + "/products/hat")


def test_redirect_to_disallowed_does_not_read_dom():
    page = _Page(BASE + "/products/hat")
    site = _Site(redirect={BASE + "/cart": BASE + "/checkouts/cn/secret"})
    res = {"path": []}
    assert P._open_cart_fallbacks(site, page, BASE, res) == "disallowed"
    assert res["step_reached"] == "checkout_disallowed"
    assert "not read" in res["n"]
    assert all("/checkouts/" not in url for _k, url in page.reads)

    page = _Page(BASE + "/winkelwagen")
    site = _Site()
    page.url = BASE + "/checkouts/cn/late"
    res = {"path": []}
    assert P._note_cart_nav(res, page, 200, "cart", site, BASE) == "disallowed"
    assert all("/checkouts/" not in url for _k, url in page.reads)

    page = _Page(BASE + "/cart", body="cart")
    site = _Site(redirect={BASE + "/cart": BASE + "/checkouts/cn/reload"})
    res = {"path": []}
    assert P._reload_cart(site, page, BASE, res) == "disallowed"
    assert all("/checkouts/" not in url for _k, url in page.reads)

    page = _Page(BASE + "/products/hat")
    def wait_for_url(pred, wait_until="commit", timeout=5000):
        page.url = BASE + "/checkouts/cn/delayed"
    page.wait_for_url = wait_for_url
    el = _El("Checkout")
    site = _Site()
    res = {"path": []}
    P._match_selectors  # keep symbol
    orig = P._match_selectors
    P._match_selectors = lambda *a, **k: ("sel", "Checkout", el)
    try:
        assert P._consume_drawer(site, page, BASE, res, ("checkout", "sel", "Checkout")) == "disallowed"
    finally:
        P._match_selectors = orig
    assert el.clicked
    assert all("/checkouts/" not in url for _k, url in page.reads)

    page = _Page(BASE + "/checkout", title="Checkout", body="pay")
    def wait_for_selector(*a, **k):
        page.url = BASE + "/checkouts/cn/spa"
    page.wait_for_selector = wait_for_selector
    page.fields = []
    site = _Site()
    res = {"path": []}
    assert P.settle_checkout_reads(site, page, BASE, res) is None
    assert res["step_reached"] == "checkout_disallowed"
    assert all("/checkouts/" not in url for _k, url in page.reads)


def test_place_order_labels_and_order_guard():
    for lab in ("Effettua ordine", "Effettua l'ordine", "Concludi ordine", "Conferma ordine",
                "Bestelling plaatsen", "Zahlungspflichtig bestellen", "Jetzt kaufen", "Kostenpflichtig bestellen",
                "Realizar el pedido", "Finalizar pedido", "Valider la commande", "Payer", "Zahlen", "Betalen", "Pagar", "Paga ora"):
        assert P.FORBIDDEN.search(lab), lab
    assert "Concludi ordine" not in " ".join(P.CHECKOUT_SEL)
    assert P.ROLE_RX["checkout"].search("Concludi ordine") is None
    product = _Page(BASE + "/products/hat")
    cart = _Page(BASE + "/cart")
    assert P._skip_order_control(product, _El("Commander"), "Commander")
    assert not P._skip_order_control(cart, _El("Commander"), "Commander")
    assert P._skip_order_control(product, _El("Passer la commande"), "Passer la commande")
    assert not P._skip_order_control(cart, _El("Passer la commande"), "Passer la commande")
    place = _El("Continue", attrs={"id": "place_order", "name": "woocommerce_checkout_place_order"})
    assert P._is_place_order_el(place)
    assert P._skip_order_control(cart, place, "Continue")
    named = _El("Pay", attrs={"id": "x", "name": "place_order"})
    assert P._skip_order_control(cart, named, "Pay")
    dashed = _El("Pay", attrs={"id": "place-order"})
    assert P._skip_order_control(cart, dashed, "Pay")
    for method, url in (
        ("POST", "https://shop.example/?wc-ajax=checkout"),
        ("POST", "https://shop.example/wp-json/wc/store/v1/checkout"),
        ("POST", "https://shop.example/wp-json/wc/store/checkout"),
        ("POST", "https://shop.example/rest/default/V1/guest-carts/abc/payment-information"),
        ("POST", "https://shop.example/api/2/commerce/orders"),
        ("POST", "https://shop.example/checkouts/unstable/graphql?operationName=SubmitForCompletion"),
        ("POST", "https://shop.example/index.php?controller=order&step=4"),
        ("POST", "https://shop.example/index.php?controller=order-confirmation"),
    ):
        assert order_guard.is_denied(method, url), url
    assert not order_guard.is_denied("GET", "https://shop.example/?wc-ajax=checkout")
    assert not order_guard.is_denied("POST", "https://shop.example/cart/add.js")
    class Route:
        def __init__(self, fallback=True):
            self.calls = []
            self._fallback = fallback
        def abort(self, reason):
            self.calls.append(("abort", reason))
        def fallback(self):
            self.calls.append(("fallback",))
        def continue_(self):
            self.calls.append(("continue",))
    class Req:
        def __init__(self, method, url):
            self.method, self.url = method, url
    class Ctx:
        def route(self, pattern, handler):
            self.handler = handler
    ctx = Ctx(); order_guard.install(ctx)
    route = Route()
    ctx.handler(route, Req("GET", BASE + "/cart"))
    assert route.calls == [("fallback",)]
    class NoFallback:
        def __init__(self):
            self.calls = []
        def abort(self, reason):
            self.calls.append(("abort", reason))
        def continue_(self):
            self.calls.append(("continue",))
    route = NoFallback()
    ctx.handler(route, Req("GET", BASE + "/cart"))
    assert route.calls == [("continue",)]
    route = Route()
    ctx.handler(route, Req("POST", BASE + "/?wc-ajax=checkout"))
    assert route.calls[0][0] == "abort"


def test_realistic_fields_do_not_stamp_checkout(monkeypatch):
    monkeypatch.setattr(P.time, "sleep", lambda *a, **k: None)
    rows = [
        {"desc": "quantity", "autocomplete": "", "chrome": True},
        {"desc": "q search", "autocomplete": "", "chrome": True},
        {"desc": "newsletter email", "autocomplete": "email", "chrome": True},
        {"desc": "coupon", "autocomplete": "", "chrome": True},
    ]
    page = _Page("https://honeysmithbees.com/shop/1lb-classic-honey/")
    page.fields = rows
    def eval_on_selector_all(sel, js):
        page.reads.append(("eval", page.url))
        if "footer" in (js or "") or "payment" in (sel or ""):
            return []  # footer payment icons excluded by the payment_text filter
        return rows
    page.eval_on_selector_all = eval_on_selector_all
    assert P.checkout_fields(page) == []
    assert P._checkout_evidence(page) == "no"
    el = _El("Checkout")
    monkeypatch.setattr(P, "_match_selectors", lambda *a, **k: ("[role=dialog] button:has-text('Checkout')", "Checkout", el))
    site = _Site()
    res = {"path": []}
    assert P._consume_drawer(site, page, "https://honeysmithbees.com", res, ("checkout", "[role=dialog] button:has-text('Checkout')", "Checkout")) is None
    assert res.get("step_reached") != "checkout"
    assert el.clicked
    cart = _Page(BASE + "/cart", body="How would you like to pay? payment options")
    cart.fields = rows
    cart.eval_on_selector_all = lambda sel, js: [] if ("footer" in (js or "") or "payment" in sel) else rows
    assert P.checkout_transition_ok(cart, "payment") is False


def test_unknown_evidence_on_unchanged_url_does_not_stamp_checkout(monkeypatch):
    page = _Page("https://honeysmithbees.com/shop/1lb-classic-honey/")
    def boom(*a, **k):
        raise RuntimeError("boom")
    page.eval_on_selector_all = boom
    el = _El("Checkout")
    monkeypatch.setattr(P, "_match_selectors", lambda *a, **k: ("sel", "Checkout", el))
    res = {"path": []}
    assert P._consume_drawer(_Site(), page, "https://honeysmithbees.com", res, ("checkout", "sel", "Checkout")) is None
    assert res.get("step_reached") != "checkout"
    assert P._checkout_evidence(page) == "unknown"


def test_soft_404_lang_guess_budget_cart_button_and_url_rx(monkeypatch):
    monkeypatch.setattr(P.time, "sleep", lambda *a, **k: None)
    page = _Page(BASE + "/products/hat", title="Page not found", body="404 niet gevonden")
    site = _Site(status={"/cart": 200, "/bag": 200})
    def goto(page, url):
        site.gone.append(url)
        page.url = url
        if url.endswith("/bag"):
            page._title = "Bag"
            page.body = "2 items"
        else:
            page._title = "Page not found"
            page.body = "404 niet gevonden"
        return 200
    site.goto = goto
    res = {"path": []}
    assert P._open_cart_fallbacks(site, page, BASE, res) == "cart"
    assert site.gone[0].endswith("/cart") and site.gone[1].endswith("/bag")
    html = "<html lang='en'><a hreflang='fr'>Panier</a></html>"
    assert P.order_cart_fallback_paths(html=html, lang="en")[0] == "/cart"
    assert P._locale_cart_path(html, "en", "") is None
    res = {"path": [], "guess_loads": 5}
    site = _Site()
    assert P._open_cart_fallbacks(site, _Page(BASE + "/products/hat"), BASE, res) == "http_error"
    assert site.gone == []
    res = {"path": [], "guess_loads": 5}
    assert P.direct_checkout_fallback(site, _Page(BASE + "/cart"), BASE, res) is None
    assert site.gone == []
    add = _El("Add to cart", attrs={"class": "add-to-cart cart", "aria-label": "Add to cart"})
    remove = _El("Remove", attrs={"class": "cart-remove", "aria-label": "Remove"})
    real = _El("Cart", attrs={"class": "header-cart", "aria-label": "Cart"})
    page = _Page(BASE + "/products/hat", links={"button[class*=cart i]": [add, remove, real]})
    assert P.open_cart_button(_Site(), page) is True
    assert add.clicked is False and remove.clicked is False and real.clicked is True
    for bad in ("/products/bag", "/collections/basket/products/gift", "/produit/panier/", "/p/hat"):
        assert P.CART_URL_RX.search(bad) is None
    assert P.CART_URL_RX.search(P._path_only(BASE + "/p/hat?from=/cart")) is None
    assert P.CART_URL_RX.search("/cart")
    assert P.CART_URL_RX.search("/en/winkelwagen/")
    assert P.CART_URL_RX.search("/fr-ca/panier")


def test_offsite_stop_fallback_exception_empty_cart_and_assets(monkeypatch):
    monkeypatch.setattr(P.time, "sleep", lambda *a, **k: None)
    site = _Site()
    site._robots_host = "shop.example"
    page = _Page("https://pay.evil.test/login")
    res = {"path": []}
    assert P.landed_ok(site, page, BASE, res) is False
    assert res["step_reached"] == "checkout_offsite"
    assert page.reads == []
    calls = []
    def load_robots(ctx, base):
        calls.append(base)
        rp = crawl.Rfc9309Robots(); rp.parse(["User-agent: *", "Allow: /"])
        return rp, {"status": 200}
    monkeypatch.setattr(crawl, "load_robots", load_robots)
    site = _Site()
    site._robots_host = "shop.example"
    site.ctx = object()
    site.rp = crawl.Rfc9309Robots(); site.rp.parse(["User-agent: *", "Allow: /"])
    site.allowed = lambda url: site.rp.can_fetch(crawl.UA_TOKEN, url)
    page = _Page("https://checkout.stripe.com/c/pay_x")
    res = {"path": []}
    assert P.landed_ok(site, page, BASE, res) is True
    assert calls and "stripe.com" in calls[0]
    assert res.get("step_reached") != "checkout_offsite"
    page = _Page(BASE + "/products/hat")
    site = _Site(status={"/bag": 200})
    def goto(page, url):
        if url.endswith("/cart"):
            raise RuntimeError("ERR_TOO_MANY_REDIRECTS")
        site.gone.append(url)
        page.url = url
        return 200
    site.goto = goto
    res = {"path": []}
    assert P._open_cart_fallbacks(site, page, BASE, res) == "cart"
    assert any(u.endswith("/bag") for u in site.gone)
    def boom_budget(page, url):
        raise P.Budget()
    site.goto = boom_budget
    with pytest.raises(P.Budget):
        P._open_cart_fallbacks(site, _Page(BASE + "/products/hat"), BASE, {"path": []})
    for phrase in (
        "Ihr Warenkorb ist gegenwärtig leer.",
        "Dein Warenkorb ist momentan leer.",
        "Uw winkelmandje is leeg",
        "Sie haben keine Artikel im Warenkorb.",
        "Il n'y a plus d'articles dans votre panier",
        "no hay más productos en tu carrito",
        "nessun prodotto nel carrello",
    ):
        assert P.EMPTY_CART.search(phrase), phrase
    assert P.is_asset_url("/img/cart.avif")
    assert P.is_asset_url("/a/cart.png/")
    assert P.is_asset_url("/a/cart%2Epng")
    assert P.is_asset_url("/a/clip.mp4")
    assert P.is_asset_url("/a/data.json")
    assert P.is_asset_url("/cart/") is False


def test_disallowed_cart_path_label_and_click_failure():
    page = _Page(BASE + "/cart")
    site = _Site(disallow={"/cart"})
    res = {"path": []}
    assert P.landed_ok(site, page, BASE, res) is False
    assert res["step_reached"] == "cart_disallowed"
    assert "not read" in res["n"]
    page = _Page(BASE + "/products/hat")
    res = {"path": []}
    assert P._consume_drawer(_Site(), page, BASE, res, ("checkout", "missing", "Checkout")) is None
