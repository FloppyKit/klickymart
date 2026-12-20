"""Behavioral coverage for GO-KM-PROBE-V2-ROUND2 fix round 2. No live network."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import crawl
import order_guard
import checkout_probe as P

BASE = "https://shop.example"
SHOP_ROBOTS = "User-agent: *\nAllow: /\nDisallow: /checkouts/\nDisallow: /checkout\n"
SESSION = "example-checkout-session-value-0123456789"


class _Btn:
    def __init__(self, page):
        self.page = page
    def inner_text(self, timeout=1000):
        return "Accept"
    def get_attribute(self, name):
        return "Accept" if name == "aria-label" else None
    def click(self, timeout=2000):
        self.page.events.append(("click", self.page.url))


class _RecPage:
    """Records idle waits, dismiss clicks, title, and body reads. No network."""
    def __init__(self, url, landings=None):
        self.url = url
        self.landings = landings or {}
        self.events = []
        self._title = "Sign in to pay"
        self.body = "body that must not be parsed"
    def goto(self, url, timeout=None, wait_until=None):
        self.events.append(("goto", url))
        self.url = self.landings.get(url, url)
        return type("R", (), {"status": 200})()
    def wait_for_load_state(self, state="load", timeout=None):
        self.events.append(("wait", state, self.url))
    def query_selector_all(self, sel):
        self.events.append(("qsa", self.url))
        return [_Btn(self)]
    def query_selector(self, sel):
        return None
    def title(self):
        self.events.append(("title", self.url))
        return self._title
    def inner_text(self, sel="body"):
        self.events.append(("inner_text", sel, self.url))
        return self.body
    def content(self):
        self.events.append(("content", self.url))
        return "<html lang='en'></html>"
    def evaluate(self, js):
        return "en"


def _kinds(page, kind):
    return [e for e in page.events if e[0] == kind]


def _site(monkeypatch, load_robots):
    monkeypatch.setattr(P.time, "sleep", lambda *a, **k: None)
    monkeypatch.setattr(crawl, "load_robots", load_robots)
    rp = crawl.Rfc9309Robots()
    rp.parse(SHOP_ROBOTS.splitlines())
    return P.Site("shop.example", object(), rp, "/tmp/unused-shots")


def _disallow_robots(calls):
    def load_robots(ctx, origin):
        calls.append(origin)
        rp = crawl.Rfc9309Robots()
        rp.parse(["User-agent: *", "Disallow: /"])
        return rp, {"status": 200}
    return load_robots


def _failing_robots(calls):
    def load_robots(ctx, origin):
        calls.append(origin)
        raise RuntimeError("robots fetch failed")
    return load_robots


def test_cross_host_stripe_landing_is_not_idled_clicked_or_parsed(monkeypatch):
    calls = []
    site = _site(monkeypatch, _disallow_robots(calls))
    page = _RecPage(BASE + "/products/hat", {BASE + "/cart": "https://checkout.stripe.com/c/pay_x"})
    assert site.goto(page, BASE + "/cart") == 200
    assert _kinds(page, "wait") == []
    assert _kinds(page, "click") == []
    assert _kinds(page, "qsa") == []
    assert _kinds(page, "inner_text") == []
    assert calls and "stripe.com" in calls[0]

    calls.clear()
    site = _site(monkeypatch, _disallow_robots(calls))
    page = _RecPage(BASE + "/products/hat", {BASE + "/cart": "https://checkout.stripe.com/c/pay_x"})
    res = {"path": []}
    P.capture_allowed_cart_express(site, page, BASE, res)
    assert _kinds(page, "wait") == []
    assert _kinds(page, "click") == []
    assert _kinds(page, "inner_text") == []
    assert res.get("cart_methods") is None
    assert "landed_cart" not in res

    calls.clear()
    site = _site(monkeypatch, _failing_robots(calls))
    page = _RecPage(BASE + "/products/hat", {BASE + "/cart": "https://checkout.stripe.com/c/pay_x"})
    P.capture_allowed_cart_express(site, page, BASE, {"path": []})
    assert _kinds(page, "wait") == []
    assert _kinds(page, "click") == []
    assert _kinds(page, "inner_text") == []
    assert calls and "stripe.com" in calls[0]


def test_cross_host_evil_cart_landing_stops_offsite(monkeypatch):
    site = _site(monkeypatch, _disallow_robots([]))
    page = _RecPage(BASE + "/products/hat", {BASE + "/cart": "https://pay.evil.test/session/abc"})
    site.goto(page, BASE + "/cart")
    res = {"path": []}
    assert P.landed_ok(site, page, BASE, res) is False
    assert res["step_reached"] == "checkout_offsite"
    assert _kinds(page, "wait") == []
    assert _kinds(page, "click") == []
    assert _kinds(page, "inner_text") == []

    page = _RecPage(BASE + "/products/hat", {BASE + "/cart": "https://pay.evil.test/session/abc"})
    res = {"path": []}
    P.capture_allowed_cart_express(site, page, BASE, res)
    assert _kinds(page, "wait") == []
    assert _kinds(page, "click") == []
    assert _kinds(page, "inner_text") == []
    assert res.get("step_reached") != "checkout"


def test_direct_checkout_offsite_does_not_read_title(monkeypatch):
    site = _site(monkeypatch, _disallow_robots([]))
    page = _RecPage(BASE + "/cart", {BASE + "/finalizar-compra": "https://pay.evil.test/login"})
    res = {"path": []}
    assert P.direct_checkout_fallback(site, page, BASE, res) is None
    assert res["step_reached"] == "checkout_offsite"
    assert _kinds(page, "wait") == []
    assert _kinds(page, "click") == []
    assert _kinds(page, "title") == []
    assert _kinds(page, "inner_text") == []


def test_same_host_disallowed_checkout_still_not_idled(monkeypatch):
    site = _site(monkeypatch, _disallow_robots([]))
    secret = BASE + "/checkouts/cn/" + SESSION
    page = _RecPage(BASE + "/cart", {BASE + "/checkout": secret})
    # /checkout is disallowed before navigation; land the allowed /cart on the secret checkout instead.
    page.landings[BASE + "/cart"] = secret
    site.goto(page, BASE + "/cart")
    assert page.url == secret
    assert _kinds(page, "wait") == []
    assert _kinds(page, "click") == []
    assert _kinds(page, "inner_text") == []


def test_order_guard_denies_completion_only_in_post_body():
    url = "https://shop.example/checkouts/unstable/graphql"
    body = '{"query":"mutation { SubmitForCompletion(attemptToken: \\"x\\") { id } }"}'
    assert order_guard.is_denied("POST", url, body)
    assert order_guard.is_denied("POST", url, body.encode())
    assert order_guard.is_denied("POST", url, '{"query":"mutation { completeCheckout { id } }"}')
    assert order_guard.is_denied("POST", url, '{"query":"mutation { placeOrder { id } }"}')
    assert order_guard.is_denied("POST", url, '{"query":"mutation { submitOrder { id } }"}')
    assert not order_guard.is_denied("GET", url, body)
    cart = '{"query":"query cart { cart { id lines { id } } }"}'
    assert not order_guard.is_denied("POST", url, cart)
    assert not order_guard.is_denied("POST", "https://shop.example/cart/add.js")

    class Route:
        def __init__(self):
            self.calls = []
        def abort(self, reason):
            self.calls.append(("abort", reason))
        def fallback(self):
            self.calls.append(("fallback",))
        def continue_(self):
            self.calls.append(("continue",))
    class Req:
        def __init__(self, method, url, post_data):
            self.method, self.url, self._post = method, url, post_data
        @property
        def post_data(self):
            if self._post == "boom":
                raise RuntimeError("binary body")
            return self._post
    class Ctx:
        def route(self, pattern, handler):
            self.handler = handler
    ctx = Ctx()
    order_guard.install(ctx)
    route = Route()
    ctx.handler(route, Req("POST", url, body))
    assert route.calls == [("abort", "blockedbyclient")]
    route = Route()
    ctx.handler(route, Req("POST", url, cart))
    assert route.calls == [("fallback",)]
    route = Route()
    ctx.handler(route, Req("POST", url, "boom"))
    assert route.calls == [("fallback",)]


def test_abort_note_redacts_checkout_session_token():
    class Mini:
        d = "shop.example"
        def allowed(self, url):
            return False
        def goto(self, page, url):
            raise AssertionError(url)
    raw = "https://shop.example/checkouts/cn/%s?session=%s#frag" % (SESSION, SESSION)
    res = {"path": []}
    assert P.abort_disallowed_checkout(Mini(), type("Pg", (), {"url": raw})(), BASE, res) == "disallowed"
    note = res["n"]
    assert SESSION not in note
    assert "session=" not in note
    assert "?" not in note
    assert "#" not in note
    assert "/checkouts/<redacted>" in note
    assert "not read" in note


def test_wixstatic_is_not_a_hosted_checkout_host():
    assert "wixstatic.com" not in P.HOSTED_CHECKOUT_DOMAINS
    assert "wix.com" in P.HOSTED_CHECKOUT_DOMAINS
    site = type("S", (), {"d": "shop.example", "_robots_host": "shop.example", "base": BASE})()
    assert P.checkout_offsite(site, "https://static.wixstatic.com/media/a.png", BASE) is True
    assert P.checkout_offsite(site, "https://www.wix.com/checkout", BASE) is False


def test_robots_question_and_dollar_matches_path_query():
    crawl.robots_matcher_self_test()
    rp = crawl.Rfc9309Robots()
    rp.parse(["User-agent: *", "Allow: /", "Disallow: /*?add-to-cart=*$"])
    assert not rp.can_fetch("FloppyKitMapBot", BASE + "/?add-to-cart=12")
    assert not rp.can_fetch("FloppyKitMapBot", BASE + "/product/hat?add-to-cart=99")
    assert rp.can_fetch("FloppyKitMapBot", BASE + "/product/hat")
    assert rp.can_fetch("FloppyKitMapBot", BASE + "/?ref=cart")
    end = crawl.Rfc9309Robots()
    end.parse(["User-agent: *", "Allow: /", "Disallow: /checkout$"])
    assert not end.can_fetch("FloppyKitMapBot", BASE + "/checkout")
    assert end.can_fetch("FloppyKitMapBot", BASE + "/checkout/")
