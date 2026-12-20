"""Offline coverage for GO-KM-PROBE-V2-ROUND2. No live network."""
import os, time
from urllib.parse import urlparse
import pytest
import checkout_probe as P

BASE = "https://shop.example"


class _El:
    def __init__(self, text="", href=None, attrs=None):
        self.text, self.href, self.attrs = text, href, attrs or {}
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
    def __init__(self, url, links=None, html="", lang=""):
        self.url = url
        self.links = links or {}
        self.html = html
        self.lang = lang
        self.reads = []
    def locator(self, sel):
        return _Loc(self.links.get(sel, []))
    def wait_for_load_state(self, *a, **k):
        return None
    def wait_for_selector(self, *a, **k):
        return None
    def content(self):
        self.reads.append(("content", self.url))
        return self.html
    def evaluate(self, js):
        return self.lang
    def eval_on_selector_all(self, sel, js):
        self.reads.append(("eval", self.url, sel))
        return []
    def inner_text(self, sel="body"):
        self.reads.append(("text", self.url))
        if "/checkouts/" in (self.url or ""):
            raise AssertionError("read robots-disallowed checkout")
        return "Subtotal $12\nShipping: $4"
    def query_selector_all(self, sel):
        return []
    def title(self):
        return "Shop"


class _Site:
    def __init__(self, status=None, disallow=()):
        self.status = status or {}
        self.disallow = set(disallow)
        self.gone, self.checked = [], []
    def allowed(self, url):
        path = urlparse(url).path or "/"
        ok = path not in self.disallow and url not in self.disallow and "/checkouts/" not in url
        self.checked.append((url, ok))
        return ok
    def tick(self):
        return None
    def goto(self, page, url):
        assert self.allowed(url), url
        self.gone.append(url)
        page.url = url
        return self.status.get(url, self.status.get(urlparse(url).path, 200))
    def shot(self, page, tag):
        return None


def test_is_asset_url_rejects_static_and_accepts_cart_paths():
    assert P.is_asset_url("/wp-content/uploads/2017/06/cart.png")
    assert P.is_asset_url("https://shop.example/wp-content/uploads/2017/06/cart.PNG?v=1")
    assert P.is_asset_url("/images/cart.jpg#frag")
    assert P.is_asset_url("/a/cart.JPEG")
    assert P.is_asset_url("/icon.svg")
    assert P.is_asset_url("/photo.webp")
    assert P.is_asset_url("/theme.css")
    assert P.is_asset_url("/app.js")
    assert P.is_asset_url("/sprite.gif")
    assert P.is_asset_url("/favicon.ico")
    assert P.is_asset_url("/doc.pdf")
    assert P.is_asset_url("/font.woff")
    assert P.is_asset_url("/font.woff2")
    for ok in ("/cart", "/cart/", "/cart-page", "/winkelwagen/", "https://shop.example/warenkorb", "/carrello?x=1"):
        assert P.is_asset_url(ok) is False


def test_order_cart_fallback_paths_wix_and_locales():
    assert P.order_cart_fallback_paths()[0] == "/cart"
    assert P.order_cart_fallback_paths(html="<html lang='en'><body>Shop</body></html>", lang="en-US")[0] == "/cart"
    wix = "<html><script src='https://static.wixstatic.com/x.js'></script><div data-hook=\"add-to-cart\"></div></html>"
    assert P.order_cart_fallback_paths(html=wix)[0] == "/cart-page"
    assert P.order_cart_fallback_paths(url="https://shop.example/product-page/hat")[0] == "/cart-page"
    assert P.order_cart_fallback_paths(html="<html><body class='wix-stores'></body></html>")[0] == "/cart-page"
    assert P.order_cart_fallback_paths(lang="nl-NL")[0] == "/winkelwagen"
    assert P.order_cart_fallback_paths(html="<html lang='nl'>")[0] == "/winkelwagen"
    assert P.order_cart_fallback_paths(html="Uw winkelwagen is klaar")[0] == "/winkelwagen"
    assert P.order_cart_fallback_paths(lang="de")[0] == "/warenkorb"
    assert P.order_cart_fallback_paths(url="https://shop.example/de/products/hut")[0] == "/warenkorb"
    assert P.order_cart_fallback_paths(lang="it")[0] == "/carrello"
    assert P.order_cart_fallback_paths(html="Aggiungi al carrello")[0] == "/carrello"
    assert P.order_cart_fallback_paths(lang="fr-FR")[0] == "/panier"
    assert P.order_cart_fallback_paths(url="https://shop.example/fr/produit/chapeau")[0] == "/panier"
    assert P.order_cart_fallback_paths(lang="es")[0] == "/carrito"
    assert P.order_cart_fallback_paths(html="carrito de compra")[0] == "/carrito"
    ordered = P.order_cart_fallback_paths(lang="nl")
    assert ordered[0] == "/winkelwagen"
    assert ordered.count("/winkelwagen") == 1
    assert "/cart" in ordered and "/cart-page" in ordered and "/carrello" in ordered
    assert set(ordered) == set(P.CART_PATHS)


def test_open_allowed_cart_404_continues_and_stops_on_wall(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)
    page = _Page(BASE + "/products/hat")
    site = _Site(status={"/cart": 404, "/bag": 200})
    res = {"path": []}
    opened = P.open_allowed_cart(site, page, BASE, res)
    assert opened == "cart"
    assert site.gone == [BASE + "/cart", BASE + "/bag"]
    assert res["cart_http"] == 200
    assert [row[2] for row in res["path"]] == [404, 200]
    assert all(ok for _u, ok in site.checked)

    wall = _Site(status={"/cart": 403, "/bag": 200, "/basket": 200})
    res = {"path": []}
    opened = P.open_allowed_cart(wall, _Page(BASE + "/products/hat"), BASE, res)
    assert opened == "http_error" and res["cart_http"] == 403
    assert wall.gone == [BASE + "/cart"]

    limited = _Site(status={"/cart": 429, "/bag": 200})
    res = {"path": []}
    assert P.open_allowed_cart(limited, _Page(BASE + "/products/hat"), BASE, res) == "http_error"
    assert limited.gone == [BASE + "/cart"] and res["cart_http"] == 429

    five = _Site(status={"/cart": 500, "/bag": 200})
    assert P.open_allowed_cart(five, _Page(BASE + "/products/hat"), BASE, {"path": []}) == "http_error"
    assert five.gone == [BASE + "/cart"]


def test_open_allowed_cart_locale_and_wix_and_robots(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)
    nl = _Page(BASE + "/products/kaas", html="<html lang='nl'><body>winkelwagen</body></html>", lang="nl")
    site = _Site(status={"/cart": 404, "/winkelwagen": 200, "/bag": 404})
    res = {"path": []}
    assert P.open_allowed_cart(site, nl, BASE, res) == "cart"
    assert site.gone[0] == BASE + "/winkelwagen"
    assert "/checkouts/" not in "".join(site.gone)

    wix = _Page(BASE + "/product-page/hat", html="<html><img src='https://static.wixstatic.com/media/a.png'></html>")
    site = _Site(status={"/cart": 404, "/cart-page": 200})
    res = {"path": []}
    assert P.open_allowed_cart(site, wix, BASE, res) == "cart"
    assert site.gone == [BASE + "/cart-page"]

    # /cart 404 must not be the end of the search when a later allowed path is real.
    both = _Page(BASE + "/products/hat", lang="nl")
    site = _Site(status={"/winkelwagen": 404, "/cart": 200})
    res = {"path": []}
    assert P.open_allowed_cart(site, both, BASE, res) == "cart"
    assert site.gone == [BASE + "/winkelwagen", BASE + "/cart"]
    assert res["path"][0][2] == 404 and res["cart_http"] == 200

    blocked = _Site(disallow={"/cart", "/bag", "/basket", "/carrito", "/warenkorb", "/panier", "/winkelwagen", "/cart-page", "/carrello"})
    res = {"path": []}
    assert P.open_allowed_cart(blocked, _Page(BASE + "/products/hat"), BASE, res) is None
    assert blocked.gone == []
    assert res["n"] == "robots disallows cart paths; stopped"
    assert res["robots_stop"] == "/cart"
    assert blocked.checked and all(ok is False for u, ok in blocked.checked if urlparse(u).path in blocked.disallow)
    assert any(u.endswith("/products/hat") and ok for u, ok in blocked.checked)

    partial = _Site(disallow={"/cart", "/bag", "/basket"})
    res = {"path": []}
    assert P.open_allowed_cart(partial, _Page(BASE + "/products/hat"), BASE, res) == "cart"
    assert partial.gone == [BASE + "/carrito"]
    assert all("/cart" not in urlparse(u).path or urlparse(u).path == "/carrito" for u in partial.gone)
    assert BASE + "/cart" not in partial.gone


def test_open_allowed_cart_all_404_and_skips_asset_links(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)
    site = _Site(status=dict.fromkeys(("/cart", "/bag", "/basket", "/carrito"), 404))
    res = {"path": [], "step_reached": "added_to_cart"}
    opened = P.open_allowed_cart(site, _Page(BASE + "/products/hat"), BASE, res)
    assert opened == "http_error" and res["cart_http"] == 404
    assert len(site.gone) == 4
    assert P.mark_cart_step(res, opened) is False

    png = _El("cart", href="/wp-content/uploads/2017/06/cart.png")
    real = _El("Winkelwagen", href="/winkelwagen")
    links = {
        "a[href*='/cart']": [png],
        "a[href*='/winkelwagen']": [real],
        "[class*=drawer i] a[href*='/cart']": [png],
        "[class*=drawer i] a[href*='/winkelwagen']": [real],
    }
    page = _Page(BASE + "/products/hat", links=links)
    site = _Site()
    assert P.visible_cart_url(site, page) == BASE + "/winkelwagen"
    action = P.drawer_action(site, page)
    assert action[0] == "view_cart" and action[1] == BASE + "/winkelwagen"
    assert png.clicked is False
    only = _Page(BASE + "/products/hat", links={"a[href*='/cart']": [png], "[class*=drawer i] a[href*='/cart']": [png]})
    assert P.visible_cart_url(site, only) is None
    assert P.drawer_action(site, only) is None


def test_square_category_filtered_and_strong_product_rank():
    cat = "/shop/pokemon-tcg/VBJX2Z4JSDBA5CC5DXC2QWCA"
    prod = "/product/ap-blue-hoodie/38"
    assert P.is_square_category_path(cat)
    assert P.is_square_category_path(cat + "/")
    assert P.is_square_category_path(prod) is False
    assert P.is_non_product_path(cat)
    assert P.is_non_product_path(prod) is False
    assert P.PRODUCT_HREF.search(prod)
    hops = P.collection_links([(BASE + cat, "Pokemon"), (BASE + prod, "Hoodie")], BASE)
    assert hops == [BASE + cat]
    html = """<script type="application/ld+json">{"@type":"ItemList","itemListElement":[
      {"@type":"ListItem","url":"https://shop.example/shop/pokemon-tcg/VBJX2Z4JSDBA5CC5DXC2QWCA"},
      {"@type":"Product","url":"https://shop.example/product/ap-blue-hoodie/38"}]}</script>"""
    assert P.jsonld_product_urls(html, BASE) == [BASE + prod]
    xml = f"<urlset><loc>{BASE}{cat}</loc><loc>{BASE}{prod}</loc></urlset>"
    leaves = P.sitemap_leaf_urls(xml, BASE, from_product_sitemap=True)
    assert BASE + prod in leaves and all("VBJX" not in u for u in leaves)
    shallow = BASE + "/shop/arrangement"
    strong = [BASE + p for p in ("/shop/p/item", "/store/p/item", "/product-page/item", "/prodotto/item", "/produit/item", "/produkte/item", "/producto/item")]
    ranked = P.rank_products(strong + [shallow])
    assert ranked.index(shallow) == len(ranked) - 1
    for u in strong:
        assert ranked.index(u) < ranked.index(shallow)


def test_empty_cart_multilingual_and_checkout_phrases():
    samples = [
        "Il carrello è attualmente vuoto",
        "carrello vuoto",
        "winkelwagen is momenteel leeg",
        "winkelmand is leeg",
        "Ihr Warenkorb ist derzeit leer",
        "warenkorb ist aktuell leer",
        "warenkorb ist leer",
        "Votre panier est actuellement vide",
        "panier est vide",
        "carrito está actualmente vacío",
        "carrito esta vacio",
        "Your cart is currently empty",
    ]
    for s in samples:
        assert P.EMPTY_CART.search(s), s
    assert P.EMPTY_CART.search("1 item in your cart") is None
    rx = P.ROLE_RX["checkout"]
    for phrase in ("Ga door naar afrekenen", "Procedi all'ordine", "Weiter zur Kasse", "Passer la commande"):
        assert rx.search(phrase), phrase
    assert rx.search("Concludi ordine") is None
    assert P.FORBIDDEN.search("Concludi ordine")
    assert "/afrekenen" in P.CHECKOUT_PATHS and "/cassa" in P.CHECKOUT_PATHS
    for sel in (".sqs-add-to-cart-button", "[data-test='add-to-cart']", "[data-hook='add-to-cart']"):
        assert sel in P.ATC_SEL
    for sel in ("[data-hook='cart-widget-button']", "button[data-testid*=cart i]", "[data-hook='checkout-button']"):
        assert sel in P.CART_BUTTON_SEL or sel in P.DRAWER_CHECKOUT_SEL or sel in P.CHECKOUT_SEL


def test_consume_drawer_stuck_click_does_not_promote(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)
    page = _Page("https://honeysmithbees.com/shop/1lb-classic-honey/")
    site = _Site()
    res = {"path": []}
    opened = P._consume_drawer(site, page, "https://honeysmithbees.com", res, ("checkout", "[role=dialog] button", "Checkout"))
    assert opened is None
    assert res.get("step_reached") != "checkout"
    assert res["path"] == []
    assert site.gone == []
    # URL actually moved to an allowed checkout: still checkout, even before fields hydrate.
    class Moved(_Page):
        def locator(self, sel):
            if "Checkout" in sel or "checkout" in sel:
                return _Loc([_El("Checkout")])
            return _Loc([])
    moved = Moved("https://shop.example/products/hat")
    btn_site = _Site()
    real_click = _El.click
    el = _El("Checkout")
    def click(self, timeout=10000):
        real_click(self, timeout=timeout)
        moved.url = "https://shop.example/checkout"
    el.click = click.__get__(el, _El)
    moved.links = {}
    monkeypatch.setattr(P, "_match_selectors", lambda *a, **k: ("sel", "Checkout", el))
    res = {"path": []}
    assert P._consume_drawer(btn_site, moved, BASE, res, ("checkout", "sel", "Checkout")) == "checkout"
    assert res["path"][0][0] == "drawer_checkout"
    assert btn_site.gone == []


def test_disallowed_checkout_captures_cart_express_without_reading_checkout(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda *a, **k: None)
    page = _Page("https://shop.example/checkouts/cn/secret-token")
    shop = _El("Shop Pay", attrs={"aria-label": "Shop Pay"})
    paypal = _El("", attrs={"title": "PayPal", "src": "https://www.paypal.com/sdk"})
    def locator(sel):
        if page.url.rstrip("/").endswith("/cart") and ("Shop Pay" in sel or "paypal" in sel.lower() or "PayPal" in sel):
            if "PayPal" in sel or "paypal" in sel:
                return _Loc([paypal])
            if "Shop Pay" in sel:
                return _Loc([shop])
        return _Loc([])
    page.locator = locator
    site = _Site()
    res = {"path": []}
    opened = P._consume_drawer(site, page, BASE, res, ("checkout", "[data-hook='checkout-button']", "Checkout"))
    assert opened == "disallowed"
    assert res["step_reached"] == "checkout_disallowed"
    assert "not read" in res["n"] and "/checkouts/<redacted>" in res["n"]
    assert "secret-token" not in res["n"]
    assert site.gone == [BASE + "/cart"]
    assert res["cart_http"] == 200
    codes = {m["c"] for m in res["cart_methods"]}
    assert "spay" in codes and "pp" in codes
    assert res["landed_cart"]["ship"]["amount"] is True
    assert all("/checkouts/" not in rec[1] for rec in page.reads)
    # checkout_click uses the same helper and must not revisit /cart once it was loaded.
    again = {"path": [], "cart_http": 200, "cart_methods": res["cart_methods"]}
    assert P.abort_disallowed_checkout(site, _Page("https://shop.example/checkouts/cn/other"), BASE, again) == "disallowed"
    assert site.gone == [BASE + "/cart"]
    # no cart yet, /cart robots-disallowed: do not navigate, do not read checkout.
    denied = _Site(disallow={"/cart"})
    page2 = _Page("https://shop.example/checkouts/cn/x")
    res2 = {"path": []}
    assert P.abort_disallowed_checkout(denied, page2, BASE, res2) == "disallowed"
    assert denied.gone == []
    assert res2.get("cart_methods") is None
    assert all(kind != "text" or "/checkouts/" not in url for kind, url in page2.reads)


def test_checkout_transition_requires_real_dom_on_localized_carts():
    class Page:
        def __init__(self, url, fields=None, pay=""):
            self.url = url
            self._fields = fields or []
            self._pay = pay
        def inner_text(self, sel="body"):
            return "How would you like to pay? payment options"
        def eval_on_selector_all(self, sel, js):
            if "payment" in sel:
                return [self._pay] if self._pay else []
            return self._fields
    body = "payment"
    for url in (BASE + "/cart", BASE + "/cart/", BASE + "/winkelwagen", BASE + "/warenkorb/", BASE + "/cart-page", BASE + "/carrello"):
        page = Page(url)
        assert P.PAY_SCREEN_RX.search(page.inner_text())
        assert P.checkout_transition_ok(page, body) is False
    assert P.checkout_transition_ok(Page(BASE + "/cart", fields=["email"]), body) is True
    assert P.checkout_transition_ok(Page(BASE + "/winkelwagen", pay="PayPal"), body) is True
    assert P.checkout_transition_ok(Page(BASE + "/checkout"), "payment") is True


def test_cart_reload_uses_current_url_and_safety_rails_hold():
    src = open(os.path.join(os.path.dirname(__file__), "..", "checkout_probe.py")).read()
    idx = src.index('["cart_reload"')
    window = src[max(0, idx - 420):idx + 40]
    assert "reload_url" in window
    assert 'base + "/cart"' not in window
    assert "wait_atc_settle(page, 2500)" in src
    assert "wait_spa_checkout(page, 3000)" in src
    assert src.count("abort_disallowed_checkout(") >= 2
    assert "order_guard.install(ctx)" in src
    assert 'get("tos") == "bans-automation"' in src
    assert P.MAX_LOADS == 24 and P.SPACING >= 2.0
    assert P.FORBIDDEN.search("Place Order") and P.FORBIDDEN.search("Pay Now")
    assert "<address>" in src
