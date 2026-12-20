#!/usr/bin/env python3
"""Guest checkout probe: add one cheap in-stock item to cart, go to checkout ONLY up to the payment-method screen,
record offered methods, stop. Never submits an order, never logs in or creates an account, never types personal data.
Usage: checkout_probe.py --only a.com,b.com [--out out/checkout.jsonl]   |   checkout_probe.py --candidates out/btc-candidates.txt
Reuses crawl.py's UA, robots and wall helpers by import (their behavior is unchanged)."""
import argparse, inspect, json, os, re, sys, time
from urllib.parse import urljoin, urlparse, unquote
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import crawl
from url_redact import redact
from checkout_parse import find_methods, find_processors, classify_gate, btc_offered, privacy_hints, PAY_SCREEN_RX

MAX_LOADS = 24
NAV_TIMEOUT = max(crawl.NAV_TIMEOUT, 60000)   # big retailers (bestbuy.com) take >30s to DOMContentLoaded headless
# Matt's rule (2026-10-29): guest contact step only. Never card, phone, address, account, or order submission.
CONTACT_NAME = "Klicky Bot"
CONTACT_EMAIL_FMT = "bot+{slug}@klickymart.com"
CONTINUE_SEL = ["button:has-text('Continue to payment')", "button:has-text('Continue to shipping')",
                "button:has-text('Continue')", "button:has-text('Next')"]
SPACING = max(2.0, crawl.PACE)
FORBIDDEN = re.compile(r"(?i)place (your )?order|complete (order|purchase)|pay now|confirm|submit|buy now|sign ?in|log ?in|create account|register|subscribe|pay \$"
    r"|effettua (l')?ordine|concludi (l')?ordine|conferma ordine|bestelling plaatsen|(zahlungspflichtig|jetzt) (bestellen|kaufen)|kostenpflichtig bestellen"
    r"|realizar (el )?pedido|finalizar pedido|valider (la )?commande|\bpayer\b|\bzahlen\b|\bbetalen\b|\bpagar\b|paga ora")
ATC_SEL = ["form[action*='/cart/add'] button[type=submit]", "form[action*='/cart/add'] [name=add]",
           "button[name=add-to-cart]", "button.single_add_to_cart_button", "[data-testid*=add-to-cart i]",
           "button:has-text('Add to cart')", "button:has-text('Add to Cart')", "button:has-text('Add to bag')",
           "button:text-matches('add to (cart|bag|basket)', 'i')", "[role=button]:text-matches('add to (cart|bag)', 'i')",
           "[aria-label*='add to cart' i]", "[aria-label*='add to bag' i]", "input[type=submit][value*='cart' i]",
           "form[action*='cart'] button[type=submit]", "form[action*='basket'] button[type=submit]",
           "button:text-matches('^\\s*(add|buy|order)( now| it| to cart)?\\s*$', 'i')"]
CHECKOUT_SEL = ["button[name=checkout]", "a.checkout-button", "a[href*='/checkout']", "button:has-text('Check out')",
                "button:has-text('Checkout')", "a:has-text('Checkout')", "a:has-text('Proceed to checkout')",
                "button:has-text('Begin checkout')", "a:has-text('Begin checkout')",
                "button:has-text('Go to checkout')", "a:has-text('Go to checkout')",
                "button:has-text('Continue to checkout')", "a:has-text('Continue to checkout')",
                "button:has-text('Secure checkout')", "a:has-text('Secure checkout')",
                "button:has-text('Proceed to purchase')", "a:has-text('Proceed to purchase')",
                "button:has-text('Finalizar compra')", "a:has-text('Finalizar compra')",
                "button:has-text('Ir a pagar')", "a:has-text('Ir a pagar')",
                "button:has-text('Zur Kasse')", "a:has-text('Zur Kasse')",
                "button:has-text('Commander')", "a:has-text('Commander')",
                "button:has-text('Afrekenen')", "a:has-text('Afrekenen')",
                "button:has-text('Procedi al checkout')", "a:has-text('Procedi al checkout')",
                "input[name=checkout]", "button:text-matches('check ?out|proceed', 'i')", "a:text-matches('check ?out|proceed', 'i')",
                "[aria-label*='checkout' i]", "[data-testid*=checkout i]",
                "button[class*=checkout i]", "a[class*=checkout i]",
                "form[action*=checkout] button[type=submit]",
                "[data-hook='checkout-button']",
                "button:has-text('Ga door naar afrekenen')", "a:has-text('Ga door naar afrekenen')",
                "button:has-text('Procedi all\\'ordine')", "a:has-text('Procedi all\\'ordine')",
                "button:has-text('Weiter zur Kasse')", "a:has-text('Weiter zur Kasse')",
                "button:has-text('Passer la commande')", "a:has-text('Passer la commande')"]
# WooCommerce grid quick-add / ?add-to-cart= (still label-filtered by FORBIDDEN in safe_click).
ATC_SEL = ATC_SEL + ["a[href*='add-to-cart=']", "a.ajax_add_to_cart", "button.ajax_add_to_cart",
                     "[data-action*='add-to-cart' i]", "button[class*=add_to_cart i]", "a[class*=add_to_cart i]",
                     "button.cart-button",
                     "button:has-text('Añadir al carrito')", "button:has-text('Agregar al carrito')",
                     "button:has-text('In den Warenkorb')", "button:has-text('Ajouter au panier')",
                     "button:has-text('Aggiungi al carrello')", "button:has-text('In winkelwagen')",
                     ".sqs-add-to-cart-button", "[data-test='add-to-cart']", "[data-hook='add-to-cart']"]
PRODUCT_HREF = re.compile(r"/products?/[^/?#]+|/shop/[^/?#]+/[^/?#]+|/shop/p/[^/?#]+|/shop/[^/?#]+/?$|/p/[^/?#]+|/item/[^/?#]+"
                          r"|/store/p/[^/?#]+|/store/[^/?#]+"
                          r"|/site/[^?#]+\.p$|/dp/[A-Z0-9]{10}|/ip/[^/?#]+/\d+|/gift-cards/[a-z0-9]+[_-][a-z0-9_-]+/?$|/pd/[^/?#]+|/sku/[^/?#]+|-p-\d+|/product-detail/"
                          r"|/product-page/[^/?#]+|/goods/[^/?#]+|/merch/[^/?#]+|/catalog/[^/?#]+/[^/?#]+|/detail/[^/?#]+"
                          r"|/[a-z]{2}(?:-[a-z]{2})?/products/[^/?#]+"
                          r"|/producto/[^/?#]+|/produkte/[^/?#]+|/produit/[^/?#]+|/prodotto/[^/?#]+")
SHOP_HREF = re.compile(r"(?i)/(shop|store|products|collections/all|catalog|merch|all-products|menu|order-online|buy|s/shop|s/order|tienda|winkel|boutique|productos|produkte)/?$")
NAV_TEXT_RX = re.compile(r"(?i)^(shop( all| now)?|store|products|catalog|all products|merch|gift cards|order online|tienda|winkel|boutique)$")
SITEMAP_SEED_PATHS = ("/sitemap_index.xml", "/product-sitemap.xml", "/wp-sitemap-posts-product-1.xml", "/sitemap.xml")
SITEMAP_SUB_LIMIT = 4
EXCLUDE_LEAF = re.compile(r"(?i)(?:^|/)(?:cart|checkout|checkouts|account|login|signin|sign-in|search|wp-admin|wp-login|tag|author|wishlist)(?:/|$)|\.(?:xml|jpe?g|png|gif|webp|css|js|svg|pdf)$")
DRAWER_CHECKOUT_SEL = [
    "[class*=cart-drawer i] a[href*='checkout']", "[class*=cart-drawer i] button[name=checkout]",
    "[id*=cart-drawer i] a[href*='checkout']", "[id*=cart-drawer i] button[name=checkout]",
    "[class*=mini-cart i] a[href*='checkout']", "[class*=minicart i] a[href*='checkout']",
    "[class*=mini-cart i] button[name=checkout]", "[class*=drawer i] a[href*='checkout']",
    "[class*=drawer i] button:has-text('Checkout')", "[class*=drawer i] a:has-text('Checkout')",
    "[class*=drawer i] button:has-text('Check out')", "[class*=drawer i] a:has-text('Check out')",
    "[class*=drawer i] button:has-text('Begin checkout')", "[class*=drawer i] a:has-text('Begin checkout')",
    "[data-cart-drawer] a[href*='checkout']", "[data-cart-drawer] button[name=checkout]",
    "#CartDrawer a[href*='checkout']", "#CartDrawer button[name=checkout]",
    "[role=dialog] a[href*='checkout']", "[role=dialog] button[name=checkout]",
    "[role=dialog] button:has-text('Checkout')", "[role=dialog] a:has-text('Checkout')",
    "[role=dialog] button:has-text('Check out')", "[role=dialog] a:has-text('Check out')",
    "[aria-modal=true] a[href*='checkout']", "[aria-modal=true] button[name=checkout]",
    "[aria-modal=true] button:has-text('Checkout')", "[aria-modal=true] a:has-text('Checkout')",
    "[aria-modal=true] button:has-text('Check out')", "[role=dialog] button:has-text('Finalizar compra')",
    "[role=dialog] a:has-text('Finalizar compra')", "[aria-modal=true] button:has-text('Finalizar compra')",
    "[role=dialog] button:has-text('Ir a pagar')", "[role=dialog] button:has-text('Zur Kasse')",
    "[role=dialog] button:has-text('Commander')", "[role=dialog] button:has-text('Afrekenen')",
    "[role=dialog] button:has-text('Procedi al checkout')", "[aria-modal=true] button:has-text('Zur Kasse')",
    "[data-hook='checkout-button']", "[class*=cart i] button:has-text('Checkout')",
    "[class*=cart i] a:has-text('Checkout')", "[class*=cart i] a[href*='/s/checkout']",
    "[role=dialog] [data-testid*=checkout i]", "[aria-modal=true] [data-testid*=checkout i]",
    "[class*=drawer i] [data-testid*=checkout i]", "[id*=cart-drawer i] [data-testid*=checkout i]",
]
DRAWER_VIEW_SEL = [
    "[class*=drawer i] a:has-text('View cart')", "[class*=drawer i] a:has-text('View Cart')",
    "[class*=drawer i] a:has-text('View bag')", "[class*=mini-cart i] a[href*='/cart']",
    "[class*=cart-drawer i] a[href*='/cart']", "[id*=cart-drawer i] a[href*='/cart']",
    "[class*=drawer i] a[href*='/bag']", "[class*=drawer i] a[href*='/basket']",
    "[role=dialog] a:has-text('View cart')", "[role=dialog] a:has-text('View Cart')",
    "[aria-modal=true] a:has-text('View cart')", "[role=dialog] a[href*='/cart']",
    "[aria-modal=true] a[href*='/cart']", "[role=dialog] a[href*='/bag']",
    "[class*=drawer i] a[href*='/cart-page']", "[class*=drawer i] a[href*='/winkelwagen']",
    "[class*=drawer i] a[href*='/warenkorb']", "[class*=drawer i] a[href*='/carrello']",
    "[class*=drawer i] a[href*='/panier']", "[class*=drawer i] a[href*='/carrito']",
    "[role=dialog] a[href*='/cart-page']", "[role=dialog] a[href*='/winkelwagen']",
    "[role=dialog] a[href*='/warenkorb']", "[role=dialog] a[href*='/carrello']",
    "[role=dialog] a[href*='/panier']", "[role=dialog] a[href*='/carrito']",
]
CART_LINK_SEL = ["a[href*='/cart']", "a[href*='/bag']", "a[href*='/basket']", "a[href*='/shopping-cart']",
                 "a[href*='/cart-page']", "a[href*='/winkelwagen']", "a[href*='/warenkorb']",
                 "a[href*='/carrello']", "a[href*='/panier']", "a[href*='/carrito']",
                 "a[aria-label*='cart' i]", "[aria-label*='cart' i]"]
CART_BUTTON_SEL = ["button.cart-icon", "button[class*=cart-icon i]", "button[class*=mini-cart i]",
                   "button[aria-label*=cart i]", "button[aria-label*=bag i]",
                   "[data-hook='cart-widget-button']", "button[data-testid*=cart i]", "button[class*=cart i]",
                   "[role=button][aria-label*=cart i]", ".w-nav-cart button"]
CART_BUTTON_TEXT = re.compile(r"(?i)^\s*(cart|bag|basket|carrito|warenkorb|panier)(\s*\(?\d+\)?)?\s*$")
CART_PATHS = ("/cart", "/bag", "/basket", "/carrito", "/warenkorb", "/panier", "/winkelwagen", "/cart-page", "/carrello")
# First path segment after an optional locale prefix. Never match query strings or later segments (/products/bag).
CART_URL_RX = re.compile(r"(?i)^(/[a-z]{2}(-[a-z]{2})?)?/(cart-page|cart|bag|basket|shopping-cart|winkelwagen|warenkorb|carrello|panier|carrito)(/|$)")
CART_PATH_RX = CART_URL_RX
CHECKOUT_PATHS = ("/checkout", "/checkouts", "/finalizar-compra", "/kasse", "/commande", "/afrekenen", "/cassa")
CHECKOUT_PATH_RX = re.compile(r"(?i)^(?:/[a-z]{2}(?:-[a-z]{2})?)?(?:/checkout(?:s)?|/finalizar-compra|/kasse|/commande|/afrekenen|/cassa)(?:/|$)")
CART_FALLBACK_LIMIT = 4
CHECKOUT_FALLBACK_LIMIT = 3
GUESS_BUDGET = 5
_ASSET_EXT_RX = re.compile(r"\.(?:png|jpe?g|gif|webp|svg|ico|css|js|pdf|woff2?|avif|bmp|tiff?|heic|mp4|webm|mp3|json|xml|txt|zip)$", re.I)
_CART_ONLY_FR = re.compile(r"(?i)^\s*(commander|passer la commande)\b")
_PLACE_ORDER_ID_RX = re.compile(r"(?i)place[-_]order")
_CART_REJECT_RX = re.compile(r"(?i)add|remove|delete|close|empty|clear|update|wish")
_CART_WORD_RX = re.compile(r"(?i)cart|bag|basket|winkelwagen|warenkorb|carrello|panier|carrito")
_SOFT_404_RX = re.compile(r"(?i)page not found|\b404\b|niet gevonden|nicht gefunden|introuvable|non trovata|no encontrada")
_CHECKOUT_AUTOCOMPLETE_RX = re.compile(r"(?i)(?:^|\s)(?:email|given-name|family-name|address-line1|postal-code)(?:\s|$)")
DRAWER_ROOTS = ("[role=dialog]", "[aria-modal=true]", "[class*=drawer i]", "[id*=cart-drawer i]")
HOSTED_CHECKOUT_DOMAINS = frozenset({
    "shop.app", "shopify.com", "stripe.com", "square.site", "squareup.com",
    "squarespace.com", "bigcommerce.com", "wix.com",
})
_LOCALE_CHECKOUT = (("nl", "/afrekenen"), ("de", "/kasse"), ("fr", "/commande"), ("it", "/cassa"), ("es", "/finalizar-compra"))
_SUPPORTED_CART_LANGS = frozenset({"nl", "de", "it", "fr", "es"})
SQUARE_CATEGORY_RX = re.compile(r"/shop/[^/?#]+/[A-Z0-9]{16,}/?$")
_WIX_MARKERS = ("wixstatic.com", "wix-stores", 'data-hook="add-to-cart"', "data-hook='add-to-cart'", "/product-page/")
_LOCALE_CART = (
    ("nl", "/winkelwagen", ("nl",), ("winkelwagen", "afrekenen", "winkelmand")),
    ("de", "/warenkorb", ("de",), ("warenkorb", "zur kasse")),
    ("it", "/carrello", ("it",), ("carrello",)),
    ("fr", "/panier", ("fr",), ("panier", "passer la commande")),
    ("es", "/carrito", ("es",), ("carrito", "finalizar compra")),
)
EXPRESS_METHOD_SELS = (
    ".additional-checkout-buttons", "[data-shopify='dynamic-checkout-cart']", "[data-shopify=\"dynamic-checkout-cart\"]",
    "button[aria-label*='Shop Pay' i]", "button:has-text('Shop Pay')",
    "iframe[title*='PayPal' i]", "iframe[src*='paypal']", "[aria-label*='PayPal' i]",
    "[aria-label*='Apple Pay' i]", "[aria-label*='Google Pay' i]", "[aria-label*='Amazon Pay' i]",
    "button:has-text('Apple Pay')", "button:has-text('Google Pay')", "button:has-text('Amazon Pay')",
)
TERMS_RX = re.compile(r"(?i)terms|conditions|agree|policy")
TERMS_SKIP_RX = re.compile(r"(?i)subscribe|newsletter|marketing|email|account|register")
MODAL_TRIGGER_RX = re.compile(r"(?i)check your address|select pickup location")
ADDON_RX = re.compile(r"(?i)route|routeins|shipping[- ]?protection|package[- ]?protection|navidium|corso|checkout[- ]?protection|tip\b|donation|gift[- ]?wrap|extended[- ]?warranty")

class Budget(Exception): pass

class Site:
    def __init__(self, d, ctx, rp, shots):
        self.d, self.ctx, self.rp, self.shots = d, ctx, rp, shots
        self.loads, self.last = 0, 0.0
        self.base = f"https://{d}"
        self._robots_host = site_host(self.base)
        self._origin_hosts = {self._robots_host} if self._robots_host else set()
    def allowed(self, url): return self.rp.can_fetch(crawl.UA_TOKEN, url)
    def tick(self):
        if self.loads >= MAX_LOADS: raise Budget()
        wait = SPACING - (time.time() - self.last)
        if wait > 0: time.sleep(wait)
        self.loads += 1; self.last = time.time()
    def goto(self, page, url):
        self.tick(); r = page.goto(url, timeout=NAV_TIMEOUT, wait_until="domcontentloaded")
        try: landed = page.url
        except Exception: landed = ""
        # Host + robots before networkidle or any dismiss click. Offsite and disallowed landings are not read.
        if check_landed_url(self, landed) != "ok":
            return r.status if r else None
        try: page.wait_for_load_state("networkidle", timeout=8000)
        except Exception: pass
        dismiss_overlays(page)
        return r.status if r else None
    def shot(self, page, tag):
        p = os.path.join(self.shots, f"{self.d}_{tag}.png")
        try: page.screenshot(path=p, full_page=True); return os.path.relpath(p, HERE)
        except Exception: return None

OVERLAY_RX = re.compile(r"(?i)^\s*(accept( all)?( cookies)?|i accept|agree|got it|ok|close|no,? thanks|not now|dismiss|continue shopping|stay on (this )?site|×|x)\s*$")
def dismiss_overlays(page):
    """Close cookie banners / promo modals that cover buttons. Clicks only plainly-labeled dismiss buttons."""
    try:
        for el in page.query_selector_all("button:visible,[role=button]:visible,[aria-label*=close i]:visible")[:60]:
            lab = ((el.inner_text() or "") or el.get_attribute("aria-label") or "").strip()
            if lab and len(lab) < 30 and OVERLAY_RX.match(lab) and not FORBIDDEN.search(lab):
                try: el.click(timeout=2000); time.sleep(0.4)
                except Exception: pass
    except Exception: pass

ROLE_RX = {"atc": re.compile(r"(?i)^\W*(add to (cart|bag|basket|order)|add|add item|buy gift card|purchase gift card|añadir al carrito|agregar al carrito|in den warenkorb|ajouter au panier|aggiungi al carrello|in winkelwagen)\b|\badd to (cart|bag|basket)\b|\bañadir al carrito\b|\bagregar al carrito\b|\bin den warenkorb\b|\bajouter au panier\b|\baggiungi al carrello\b|\bin winkelwagen\b"),
           "checkout": re.compile(r"(?i)^\s*(secure )?(check ?out|begin checkout|go to checkout|continue to checkout|proceed to (checkout|payment|purchase)|checkout now|finalizar compra|ir a pagar|zur kasse|commander|afrekenen|procedi al checkout|ga door naar afrekenen|procedi all'ordine|weiter zur kasse|passer la commande)\b"),
           "guest": re.compile(r"(?i)(continue|check ?out|proceed|shop) as (a )?guest|guest check ?out|continue without (an )?account|checkout without (an )?account")}

def role_click(site, page, kind):
    """Accessible-name fallback (buttons/links whose text is in nested spans, web components, etc.)."""
    rx = ROLE_RX[kind]
    for role in ("button", "link"):
        try: loc = page.get_by_role(role, name=rx)
        except Exception: continue
        try: n = min(loc.count(), 6)
        except Exception: n = 0
        for i in range(n):
            el = loc.nth(i)
            try:
                if not el.is_visible(): continue
                label = (el.inner_text(timeout=2000) or el.get_attribute("aria-label") or "").strip()
                if kind != "guest" and _skip_order_control(page, el, label): continue
                if FORBIDDEN.search(label) and kind != "guest": continue
                if kind == "guest" and re.search(r"(?i)sign ?in|log ?in|create", label) and not rx.search(label): continue
                if kind != "guest" and _locator_disabled(el): continue
                if not _href_allowed(site, page, el): continue
                if not _click_resilient(site, page, el): continue
                try:
                    if not site.allowed(page.url): return f"role={role}:{kind}", label[:80]
                except Exception: pass
                try: page.wait_for_load_state("networkidle", timeout=10000)
                except Exception: pass
                time.sleep(1.5)
                return f"role={role}:{kind}", label[:80]
            except Budget: raise
            except Exception: continue
    if kind == "atc":   # plain text node inside a clickable div/span (no button role)
        try:
            loc = page.get_by_text(re.compile(r"(?i)^\W*add to (cart|bag|basket)\W*$"))
            for i in range(min(loc.count(), 4)):
                el = loc.nth(i)
                if not el.is_visible(): continue
                label = (el.inner_text(timeout=2000) or "").strip()
                if _skip_order_control(page, el, label): continue
                if not _click_resilient(site, page, el): continue
                try:
                    if not site.allowed(page.url): return "text:atc", (label or "Add to cart")[:80]
                except Exception: pass
                try: page.wait_for_load_state("networkidle", timeout=10000)
                except Exception: pass
                time.sleep(1.5); return "text:atc", (label or "Add to cart")[:80]
        except Budget: raise
        except Exception: pass
    return None

SELECT_OPTS_JS = "os => os.filter(o => !o.disabled).map(o => ({value: o.value || '', text: (o.textContent || '').trim(), selected: !!o.selected}))"
def _option_placeholder(text, value):
    if not value or str(value) in ("", "0", "select"):
        return True
    return bool(re.match(r"(?i)^(select|choose|pick)\b", (text or "").strip()))
def _option_oos(text):
    return bool(re.search(r"(?i)out of stock|sold out|unavailable", text or ""))
def _radio_label(el):
    try:
        lab = el.evaluate("""e => {
            const id = e.id; let t = '';
            if (id) { const l = document.querySelector('label[for="'+CSS.escape(id)+'"]'); if (l) t = l.innerText || ''; }
            if (!t && e.closest && e.closest('label')) t = e.closest('label').innerText || '';
            if (!t) t = e.getAttribute('aria-label') || e.value || '';
            return t;
        }""")
        return (lab or "").strip()
    except Exception:
        try: return (el.get_attribute("aria-label") or el.get_attribute("value") or "").strip()
        except Exception: return ""
def _prefer_fulfillment(options):
    """First enabled non-modal radio, preferring ship/shipping over pickup/delivery."""
    enabled = []
    for el, label in options:
        if MODAL_TRIGGER_RX.search(label or "") or FORBIDDEN.search(label or ""): continue
        enabled.append((el, label or ""))
    if not enabled: return None
    ships = [x for x in enabled if re.search(r"(?i)\bship(ping)?\b", x[1]) and not re.search(r"(?i)pickup|pick up", x[1])]
    if len(enabled) > 1 and ships: return ships[0]
    return enabled[0]
def choose_variants(page):
    """Pick the first real option in required selects / first enabled swatch, so add-to-cart is enabled. No typing."""
    picked = []
    try:
        for el in page.query_selector_all("select:visible")[:4]:
            raw = el.eval_on_selector_all("option", SELECT_OPTS_JS) or []
            opts = []
            for o in raw:
                if isinstance(o, str):
                    opts.append({"value": o, "text": o, "selected": False})
                elif isinstance(o, dict):
                    opts.append(o)
            try: cur = el.evaluate("e => e.value")
            except Exception: cur = ""
            selected = next((o for o in opts if o.get("selected") or o.get("value") == cur), None)
            needs = (not cur or cur in ("", "0", "select") or (selected and _option_placeholder(selected.get("text"), selected.get("value"))))
            real = [o for o in opts if o.get("value") and not _option_placeholder(o.get("text"), o.get("value")) and not _option_oos(o.get("text"))]
            if real and needs:
                el.select_option(value=real[0]["value"]); picked.append("select")
        radios = []
        try: radio_els = page.query_selector_all("input[type=radio]:visible")[:20]
        except Exception: radio_els = []
        any_checked = False
        for el in radio_els:
            try:
                if el.evaluate("e => !!e.checked"): any_checked = True; continue
                if el.evaluate("e => !!e.disabled"): continue
            except Exception: pass
            label = _radio_label(el)
            if MODAL_TRIGGER_RX.search(label): continue
            radios.append((el, label))
        if radios and not any_checked:
            best = _prefer_fulfillment(radios)
            if best:
                try: best[0].check(timeout=3000); picked.append("radio")
                except Exception: pass
        for grp in page.query_selector_all("[role=radiogroup]:visible, fieldset:visible")[:3]:
            if grp.query_selector("input:checked, [aria-checked=true]"): continue
            opts = []
            try: found = grp.query_selector_all("input[type=radio]:not([disabled]), [role=radio]:not([aria-disabled=true])")[:8]
            except Exception: found = []
            if not found:
                one = grp.query_selector("input[type=radio]:not([disabled]), [role=radio]:not([aria-disabled=true])")
                found = [one] if one else []
            for opt in found:
                opts.append((opt, _radio_label(opt)))
            best = _prefer_fulfillment(opts)
            if best:
                try:
                    best[0].check(timeout=3000) if best[0].evaluate("e => e.tagName") == "INPUT" else best[0].click(timeout=3000)
                    picked.append("radio")
                except Exception: pass
        for grp in page.query_selector_all("[class*=variant i], [class*=swatch i], [data-option], form[action*=cart] [role=radiogroup], fieldset")[:6]:
            buttons = grp.query_selector_all("button, [role=button], [role=radio]")[:12]
            attrs = [_el_attrs(b) for b in buttons]
            if group_already_selected(attrs): continue
            for b, a in zip(buttons, attrs):
                if swatch_skip(a): continue
                try:
                    if not b.is_visible(): continue
                except Exception: continue
                try:
                    b.click(timeout=3000); picked.append("swatch"); break
                except Exception: continue
    except Exception: pass
    return picked

GUEST_TEXT = re.compile(r"(?i)(continue|check ?out|proceed|shop) as (a )?guest|guest check ?out|continue without (an )?account|checkout without (an )?account|no account (needed|required)")
TAX_RX = re.compile(r"(?i)\b(estimated |sales )?tax(es)?\b[^\n]{0,40}(\$\s?\d|calculated|tbd|--)")
SHIP_RX = re.compile(
    r"(?i)(?:"
    r"free\s+shipping"
    r"|(?:estimated\s+)?(?:shipping|delivery)\s*[:=]\s*\$\s?\d+(?:\.\d{2})?"
    r"|(?:estimated\s+)?(?:shipping|delivery)\b[^\n]{0,50}?calculated(?:\s+at\s+(?:the\s+)?(?:checkout|next step))?"
    r"|estimated\s+shipping"
    r"|(?:shipping|delivery)\b[^\n]{0,48}(?:\$\s?\d|free\b|calculated|tbd)"
    r")")
# Negated free-shipping / free-delivery is not a concrete amount. Judge the quote line
# once: concatenating the match onto the line invented "not free shipping" and hid the
# real result. Trailing words stay in the quote ("Free shipping not available").
_APOS = "['\u2019]"
# "no minimum for free shipping" is an offer (verify N6), not a denial. Strip it before the scan.
_NO_MINIMUM_FREE = re.compile(r"(?i)\bno\s+minimum\b(?:\s+\w+){0,8}\s+free\s+shipping\b")
_NEGATED_FREE_SHIP = re.compile(
    "(?i)(?:"
    rf"\b(?:no|not|without|never|isn{_APOS}?t)\b(?:\s+\w+){{0,6}}\s+free\s+shipping\b"
    rf"|\b(?:does(?:\s*n{_APOS}?t| not)|do not|don{_APOS}?t|can(?:not|{_APOS}t))\b(?:\s+\w+){{0,8}}\s+free\s+shipping\b"
    rf"|\bfree\s+shipping\b\s*[:\-]?\s*(?:is\s+)?(?:not\b|unavailable\b|isn{_APOS}?t\b|no longer\b|excluded\b)"
    rf"|\bexclud(?:e|es|ed|ing)\b(?:\s+\w+){{0,6}}\s+free\s+shipping\b"
    # "shipping is not free", "Delivery: not free", "Delivery isn't free"
    rf"|\b(?:shipping|delivery)\b[^\n]{{0,80}}?(?:\bnot\b|\bisn{_APOS}?t\b)\s+free\b"
    rf"|\b(?:not|isn{_APOS}?t)\s+free\b[^\n]{{0,40}}?\b(?:shipping|delivery)\b"
    ")")
def negated_free_shipping(blob):
    """True when free shipping or free delivery is denied. 'no minimum for free shipping' is not a denial."""
    blob = _NO_MINIMUM_FREE.sub(" ", blob or "")
    return bool(_NEGATED_FREE_SHIP.search(blob))
def ship_line_flags(blob):
    """amount=True for a concrete price or positive 'free'. Negated free shipping/delivery is not an amount.
    calculated_later=True when the line defers the price and there is no positive free shipping and no dollar amount.
    Never treat a negation as free."""
    blob = blob or ""
    dollar = bool(re.search(r"(?i)\$\s?\d", blob))
    positive_free = bool(re.search(r"(?i)\bfree\b", blob)) and not negated_free_shipping(blob)
    amount = dollar or positive_free
    deferred = bool(re.search(r"(?i)\bcalculated\b|\btbd\b|next step", blob))
    if deferred and not dollar and not positive_free:
        return False, True
    return amount, False
def _ship_window(text, m):
    """Keep a trailing negation on the same line. Stopping at the match hid 'not available'."""
    start = text.rfind("\n", 0, m.start()) + 1
    nl = text.find("\n", m.end())
    end = nl if nl >= 0 else min(len(text), m.end() + 96)
    return text[start:end].strip()
def landed_cost(text):
    """What the page shows before any payment step: shipping and tax lines (with amounts or 'calculated at next step')."""
    out = {}
    text = text or ""
    m = TAX_RX.search(text)
    if m:
        end = text.find("\n", m.end())
        line = text[max(0, text.rfind("\n", 0, m.start()) + 1): end if end > 0 else m.end()].strip()
        amount, _calculated_later = ship_line_flags(line)
        out["tax"] = {"q": line[:160], "amount": amount}
    ship_best = None
    for m in SHIP_RX.finditer(text):
        line = _ship_window(text, m)
        amount, calculated_later = ship_line_flags(line)
        rec = {"q": line[:160], "amount": amount, "calculated_later": calculated_later}
        if amount:
            ship_best = rec
            break
        if ship_best is None or (calculated_later and not ship_best["calculated_later"]):
            ship_best = rec
    if ship_best:
        out["ship"] = ship_best
    return out

EMPTY_CART = re.compile(
    r"(?i)(your )?(shopping )?(cart|bag|basket) is (currently )?empty|no items in (your )?(cart|bag)"
    r"|carrello\s+(?:è\s+)?(?:attualmente\s+)?vuoto"
    r"|nessun prodotto nel carrello"
    r"|winkel(?:wagen|mand(?:je)?)\s+is\s+(?:momenteel\s+)?leeg"
    r"|warenkorb\s+ist\s+(?:derzeit\s+|aktuell\s+|gegenwärtig\s+|momentan\s+|zurzeit\s+)?leer"
    r"|keine artikel im warenkorb"
    r"|panier\s+est\s+(?:actuellement\s+)?vide"
    r"|plus d['\u2019]articles dans votre panier"
    r"|carrito\s+est[aá]\s+(?:actualmente\s+)?vac[ií]o"
    r"|no hay (?:más )?(?:productos|artículos) en (?:tu|su) carrito")
STRONG_PRODUCT = re.compile(r"/site/[^?#]+\.p$|/dp/|/ip/|/products/|/product/|/gift-cards/[a-z0-9]+[_-]"
                            r"|/product-page/|/shop/p/|/store/p/|/producto/|/prodotto/|/produit/|/produkte/")
def rank_products(urls):
    seen, out = set(), []
    for u in sorted(urls, key=lambda u: (0 if STRONG_PRODUCT.search(urlparse(u).path) else 1, len(u))):
        if u not in seen: seen.add(u); out.append(u)
    return out

PRICE_CUR_RX = re.compile(r"(?i)(?:[$€£]\s?\d|\b(?:USD|EUR|GBP|CAD|AUD|BTC|sats)\b)")
def price_text_hit(text):
    """True when a product-card snippet shows a currency symbol or code and is not a whole-page dump."""
    t = text or ""
    return bool(PRICE_CUR_RX.search(t)) and len(t) < 600
PRICE_CHROME_SEL = "header, footer, nav, [role=banner], [role=navigation], [role=contentinfo]"
PRICE_BAD_PATH_SRC = r"^/(?:about(?:-us)?|contact(?:-us)?|pricing|terms(?:-of-service)?|privacy(?:-policy)?|blog|news|faq|features|solutions|signup|sign-up|register|pages|cart|checkout|account|login|signin|help|search)(?:/|$)"
PRICE_ARCHIVE_SRC = r"^/(?:shop|store|collections)/?$"
PRICE_BAD_PATH_RX = re.compile(PRICE_BAD_PATH_SRC, re.I)
PRICE_ARCHIVE_RX = re.compile(PRICE_ARCHIVE_SRC, re.I)
PRICE_LINKS_JS = """() => {
  const host = location.host, out = [];
  const cur = /(?:[$€£]\\s?\\d|\\b(?:USD|EUR|GBP|CAD|AUD|BTC|sats)\\b)/i;
  const cardSel = 'article, [class*=product i], [data-product-id]';
  const chrome = 'header, footer, nav, [role=banner], [role=navigation], [role=contentinfo]';
  const bad = new RegExp(__BAD__, 'i');
  const archive = new RegExp(__ARCH__, 'i');
  const productish = /\\/(?:products?|producto|produkte|produit|prodotto|item|goods|sku|p)\\//i;
  for (const a of document.querySelectorAll('a[href]')) {
    if (a.closest && a.closest(chrome)) continue;
    let u; try { u = new URL(a.href); } catch (e) { continue; }
    if (u.host !== host || !u.pathname || u.pathname === '/' || u.pathname.length < 2) continue;
    if (bad.test(u.pathname) || archive.test(u.pathname)) continue;
    if (/\\/(cart|checkout|account|login|signin|help|search)/i.test(u.pathname)) continue;
    let el = a, ok = false;
    for (let i = 0; i < 6 && el; i++, el = el.parentElement) {
      const t = (el.innerText || '').slice(0, 800);
      const priced = cur.test(t) && t.length < 600;
      const card = el.matches && el.matches(cardSel);
      if (priced || (card && priced)) { ok = true; break; }
      if (card && el.hasAttribute && el.hasAttribute('data-product-id') && t.length < 600 && cur.test(t)) { ok = true; break; }
    }
    if (!ok && a.closest && a.closest(cardSel)) {
      const box = a.closest(cardSel);
      const t = (box.innerText || '').slice(0, 800);
      if (cur.test(t) && t.length < 600) ok = true;
    }
    if (ok && a.offsetParent) out.push(u.href.split('#')[0]);
  }
  const uniq = [...new Set(out)];
  uniq.sort((a, b) => {
    let ap = 1, bp = 1;
    try { ap = productish.test(new URL(a).pathname) ? 0 : 1; } catch (e) {}
    try { bp = productish.test(new URL(b).pathname) ? 0 : 1; } catch (e) {}
    return ap - bp;
  });
  return uniq.slice(0, 20);
}""".replace("__BAD__", json.dumps(PRICE_BAD_PATH_SRC)).replace("__ARCH__", json.dumps(PRICE_ARCHIVE_SRC))
CATEGORY_HREF = re.compile(r"(?i)/(c|category|categories|collections|shop|browse|store|deals|gift-cards?|best-?sellers?|product-category|catalog|merch|all-products|menu|order-online|buy|s/shop|s/order|tienda|winkel|boutique|productos|produkte)(/|$)|\.c$|/cat\d")
def price_path_rejected(path):
    """True for /, archive indexes, and info/legal/cart paths that must not be treated as product tiles."""
    p = path or "/"
    if p in ("", "/") or len(p) < 2:
        return True
    return bool(PRICE_ARCHIVE_RX.search(p) or PRICE_BAD_PATH_RX.search(p))
def rank_price_links(urls):
    """Product-shaped paths ahead of generic priced links."""
    def key(u):
        path = urlparse(u).path or "/"
        return (0 if PRODUCT_HREF.search(path) else 1, len(u))
    seen, out = set(), []
    for u in sorted(urls or [], key=key):
        if u not in seen:
            seen.add(u); out.append(u)
    return out
def price_links(page):
    """Same-host links inside a card that shows a price: product tiles on home/category pages, whatever the URL shape."""
    try: raw = page.evaluate(PRICE_LINKS_JS) or []
    except Exception: return []
    kept = []
    for u in raw:
        try: path = urlparse(u).path or "/"
        except Exception: continue
        if price_path_rejected(path): continue
        kept.append(u)
    return rank_price_links(kept)

def safe_click(site, page, selectors):
    """Locator click: skip disabled/sold-out/FORBIDDEN, scroll into view, retry once after overlays. Never aborts the probe on timeout/detach."""
    for sel in selectors:
        try:
            loc = page.locator(sel)
            n = min(loc.count(), 5)
        except Exception:
            continue
        for i in range(n):
            el = loc.nth(i)
            try:
                if not el.is_visible(): continue
                if _locator_disabled(el): continue
                if not _href_allowed(site, page, el): continue
                label = (el.inner_text(timeout=2000) or el.get_attribute("value") or el.get_attribute("aria-label") or "").strip()
                if _skip_order_control(page, el, label): continue
                if not _click_resilient(site, page, el): continue
                try:
                    if not site.allowed(page.url): return sel, label[:80]
                except Exception: pass
                try: page.wait_for_load_state("networkidle", timeout=10000)
                except Exception: pass
                time.sleep(1.5)
                return sel, label[:80]
            except Budget:
                raise
            except Exception:
                continue
    return None

def site_slug(d):
    """Registrable-domain label: shop.example.co.uk -> example, store.coinkite.com -> coinkite."""
    parts = d.lower().split(".")
    if len(parts) >= 3 and len(parts[-1]) == 2 and parts[-2] in ("co", "com", "org", "net", "ac", "gov"): return parts[-3]
    return parts[-2] if len(parts) >= 2 else parts[0]

LOCAL_CFG = os.path.join(HERE, "probe.local.json")   # gitignored; holds the business address

def load_local_cfg(path=None):
    """{"name","email_fmt","address":{line1,line2,city,state,zip,country}} or {} if absent.
    path wins; else KM_PROBE_LOCAL_CFG when set and non-empty; else crawler/probe.local.json."""
    if path is None:
        env = os.environ.get("KM_PROBE_LOCAL_CFG")
        path = env if env else LOCAL_CFG
    if not path or not os.path.exists(path): return {}
    with open(path) as f: return json.load(f)
US_STATE_NAMES = {
    "AL": "Alabama", "AK": "Alaska", "AZ": "Arizona", "AR": "Arkansas", "CA": "California",
    "CO": "Colorado", "CT": "Connecticut", "DE": "Delaware", "FL": "Florida", "GA": "Georgia",
    "HI": "Hawaii", "ID": "Idaho", "IL": "Illinois", "IN": "Indiana", "IA": "Iowa",
    "KS": "Kansas", "KY": "Kentucky", "LA": "Louisiana", "ME": "Maine", "MD": "Maryland",
    "MA": "Massachusetts", "MI": "Michigan", "MN": "Minnesota", "MS": "Mississippi", "MO": "Missouri",
    "MT": "Montana", "NE": "Nebraska", "NV": "Nevada", "NH": "New Hampshire", "NJ": "New Jersey",
    "NM": "New Mexico", "NY": "New York", "NC": "North Carolina", "ND": "North Dakota", "OH": "Ohio",
    "OK": "Oklahoma", "OR": "Oregon", "PA": "Pennsylvania", "RI": "Rhode Island", "SC": "South Carolina",
    "SD": "South Dakota", "TN": "Tennessee", "TX": "Texas", "UT": "Utah", "VT": "Vermont",
    "VA": "Virginia", "WA": "Washington", "WV": "West Virginia", "WI": "Wisconsin", "WY": "Wyoming",
    "DC": "District of Columbia",
}
US_STATE_CODES = {v.lower(): k for k, v in US_STATE_NAMES.items()}
COUNTRY_ALIAS = {
    "us": ("United States", "US", "USA", "United States (US)"),
    "usa": ("United States", "US", "USA", "United States (US)"),
    "united states": ("United States", "US", "USA", "United States (US)"),
    "united states (us)": ("United States", "US", "USA", "United States (US)"),
}
def select_fill_values(kind, val):
    """Configured value plus US state code<->name and country aliases for <select> matching."""
    cands = [val] if val else []
    if kind == "addr:state" and val:
        raw = val.strip()
        code = raw.upper() if len(raw) == 2 else US_STATE_CODES.get(raw.lower())
        if code and code in US_STATE_NAMES:
            cands.extend((code, US_STATE_NAMES[code], raw))
    if kind == "addr:country" and val:
        cands.extend(COUNTRY_ALIAS.get(val.strip().lower(), ()))
    out, seen = [], set()
    for c in cands:
        if c and c not in seen:
            seen.add(c); out.append(c)
    return out

ADDR_KEYS = [("line2", r"address.?2|apartment|suite|apt|line.?2"), ("line1", r"address.?1|street|address|line.?1"),
             ("city", r"city|locality|town"), ("state", r"state|province|region|zone"),
             ("zip", r"zip|postal|postcode"), ("country", r"country")]

def field_kind(desc):
    lf = desc.lower()
    if re.search(r"card|cc-|cvc|cvv|password|expir", lf): return "forbidden"
    if re.search(r"phone|tel\b|mobile", lf): return "phone"
    if "email" in lf: return "email"
    if re.search(r"first.?name|given", lf): return "first"
    if re.search(r"last.?name|family|surname", lf): return "last"
    for k, rx in ADDR_KEYS:
        if re.search(rx, lf): return "addr:" + k
    if re.search(r"(^|\W)(full.?)?name($|\W)", lf): return "name"
    return None

def contact_plan(fields, d, cfg=None):
    """[(field_desc, kind, value)] for allowed fields. None if an address is needed but no local address is configured."""
    cfg = cfg or {}
    name = cfg.get("name", CONTACT_NAME); first, last = (name.split(" ", 1) + [""])[:2]
    email = cfg.get("email_fmt", CONTACT_EMAIL_FMT).format(slug=site_slug(d))
    addr = cfg.get("address") or {}
    vals = {"email": email, "first": first, "last": last, "name": name}
    plan = []
    for f in fields:
        k = field_kind(f)
        if k is None or k in ("forbidden", "phone"): continue
        if k.startswith("addr:"):
            if not addr: return None
            v = addr.get(k[5:])
            if v: plan.append((f, k, v))
        else: plan.append((f, k, vals[k]))
    return plan

def phone_required(page):
    try:
        return bool(page.eval_on_selector_all("input:visible",
            "els => els.some(e => /phone|tel|mobile/i.test([e.name,e.id,e.autocomplete,e.type,e.placeholder].join(' ')) && (e.required || e.getAttribute('aria-required')==='true'))"))
    except Exception: return False

def fill_contact(page, plan):
    """The only place the probe enters data. Records field names; address values are redacted in the log."""
    done = []
    for el in page.query_selector_all("input:visible,select:visible"):
        desc = " ".join(filter(None, [el.get_attribute(a) for a in ("name", "id", "autocomplete", "placeholder", "aria-label")]))
        for key, kind, val in plan:
            if desc != key or el.get_attribute("type") in ("password", "tel", "hidden"): continue
            try:
                if el.evaluate("e => e.tagName") == "SELECT":
                    picked = False
                    for cand in select_fill_values(kind, val):
                        try:
                            el.select_option(label=cand); picked = True; break
                        except Exception:
                            try:
                                el.select_option(value=cand); picked = True; break
                            except Exception: continue
                    if not picked: continue
                else: el.fill(val)
                done.append({"field": key, "kind": kind, "value": "<address>" if kind.startswith("addr:") else val})
            except Exception: pass
            break
    return done

def is_addon_product(handle, title):
    """Shipping-protection, insurance, tip, donation, and gift-wrap add-ons are not products to probe."""
    return bool(ADDON_RX.search(f"{handle or ''} {title or ''}"))
def shopify_cheapest_candidates(site, base, limit=3):
    """Up to `limit` cheapest distinct in-stock non-addon product URLs. Respects robots."""
    url = base + "/products.json?limit=250"
    if not site.allowed(url): return []
    site.tick()
    try:
        r = site.ctx.request.get(url, timeout=20000)
        if not r.ok: return []
        best = {}
        for p in r.json().get("products", []):
            handle, title = p.get("handle") or "", p.get("title") or ""
            if not handle or is_addon_product(handle, title): continue
            for v in p.get("variants", []):
                try: price = float(v.get("price") or 0)
                except (TypeError, ValueError): continue
                if not v.get("available") or price <= 0: continue
                u = f"{base}/products/{handle}?variant={v.get('id')}"
                if handle not in best or price < best[handle][0]:
                    best[handle] = (price, u)
        return [u for _price, u in sorted(best.values())[:limit]]
    except Exception: return []
def shopify_cheapest(site, base):
    cands = shopify_cheapest_candidates(site, base, limit=1)
    return cands[0] if cands else None

PAY_CONTAINER_SEL = ("#payment, .wc_payment_methods, [class*=payment-method i], [id*=payment-method i], [data-testid*=payment i], "
                     "fieldset:has(legend:text-matches('payment', 'i')), section:has(h2:text-matches('payment', 'i'))")
def payment_text(page):
    """Visible text of payment-option containers only. Footer/header/nav badges are not methods."""
    js = "els => els.filter(e => e.offsetParent && !(e.closest && e.closest('footer, header, nav, [role=contentinfo]'))).map(e => e.innerText)"
    try:
        return "\n".join(t for t in page.eval_on_selector_all(PAY_CONTAINER_SEL, js) if t)
    except Exception: return ""

def processor_urls(page):
    """Public URLs on the checkout page that mention a BTC processor (script/iframe/form/link/img), for self-hosting evidence."""
    try:
        urls = page.eval_on_selector_all("script[src],iframe[src],form[action],a[href],img[src],link[href]", "els => els.map(e => e.src || e.href || e.action)")
    except Exception: urls = []
    urls += [f.url for f in page.frames]
    return sorted({u for u in urls if re.search(r"(?i)btcpay|opennode|strike|bitpay|zaprite|ibex|lnbits|blink|coinbase", u or "")})[:20]

def site_host(url):
    try: h = (urlparse(url).hostname or "").lower()
    except Exception: return ""
    return h[4:] if h.startswith("www.") else h
def _set_site_base(site, url):
    """Remember a resolved shop origin (home or collection hop) for later host checks."""
    try: parsed = urlparse(url or "")
    except Exception: return getattr(site, "base", None)
    if parsed.scheme and parsed.netloc:
        site.base = f"{parsed.scheme}://{parsed.netloc}"
        host = site_host(site.base)
        if host:
            origins = getattr(site, "_origin_hosts", None)
            if origins is None:
                site._origin_hosts = {host}
            else:
                origins.add(host)
    return getattr(site, "base", None)
def _shop_hosts(site, base=None):
    """Hosts the cart express read may stay on. Third-party payment hosts are not included."""
    hosts = set()
    raws = []
    extra = getattr(site, "_origin_hosts", None)
    if extra:
        raws.extend(extra)
    for raw in (base, getattr(site, "base", None), getattr(site, "d", None)):
        if raw:
            raws.append(raw)
    for raw in raws:
        text = str(raw)
        if "://" not in text:
            text = "https://" + text
        host = site_host(text)
        if host:
            hosts.add(host)
    return hosts
def _on_shop_host(site, url, base=None):
    host = site_host(url)
    return bool(host) and host in _shop_hosts(site, base)
_NOTE_CHECKOUT_TOKEN = re.compile(r"(?i)/checkouts/(?:cn|c|ac|co)/[^/]+")
_NOTE_CHECKOUT_LONG = re.compile(r"(?i)/checkouts/[^/]{16,}")
def _redact_url_for_note(url):
    """Drop query/fragment and checkout session tokens before they land in res['n']."""
    try: parsed = urlparse(url or "")
    except Exception: return ""
    path = _NOTE_CHECKOUT_TOKEN.sub("/checkouts/<redacted>", parsed.path or "")
    path = _NOTE_CHECKOUT_LONG.sub("/checkouts/<redacted>", path)
    if parsed.scheme and parsed.netloc:
        return f"{parsed.scheme}://{parsed.netloc}{path}"
    return path
def same_site(url, base):
    return bool(site_host(url)) and site_host(url) == site_host(base)
def registrable_host(host):
    parts = (host or "").split(".")
    if len(parts) >= 3 and len(parts[-1]) == 2 and parts[-2] in ("co", "com", "org", "net", "ac", "gov"):
        return ".".join(parts[-3:])
    if len(parts) >= 2:
        return ".".join(parts[-2:])
    return host or ""
def is_shop_subdomain(url, base):
    """True for shop.<registrable> or store.<registrable> of base (store.blockstream.com for blockstream.com)."""
    raw = base or ""
    if raw and "://" not in raw:
        raw = "https://" + raw
    h, b = site_host(url), site_host(raw)
    if not h or not b:
        return False
    reg = registrable_host(b)
    return h in (f"shop.{reg}", f"store.{reg}")
def is_asset_url(url):
    """True for static asset paths. Query, fragment, trailing slash, and percent-encoding are ignored."""
    raw = (url or "").strip()
    if not raw:
        return False
    path = urlparse(raw).path or ""
    if not path:
        path = raw.split("?", 1)[0].split("#", 1)[0]
    path = unquote(path).rstrip("/")
    return bool(_ASSET_EXT_RX.search(path))
def _path_only(url):
    try: return urlparse(url or "").path or ""
    except Exception: return ""
def _norm_path(url):
    path = _path_only(url)
    if len(path) > 1:
        path = path.rstrip("/")
    return path.lower()
def _on_cart_path(url):
    return bool(CART_PATH_RX.search(_path_only(url)))
def _is_checkout_path(url):
    return bool(CHECKOUT_PATH_RX.search(_path_only(url)))
def _is_place_order_el(el):
    """WooCommerce place-order controls, whatever their visible label."""
    try: ident = (el.get_attribute("id") or "")
    except Exception: ident = ""
    try: name = (el.get_attribute("name") or "")
    except Exception: name = ""
    if ident == "place_order" or _PLACE_ORDER_ID_RX.search(ident or ""):
        return True
    if name == "woocommerce_checkout_place_order" or _PLACE_ORDER_ID_RX.search(name or ""):
        return True
    return False
def _skip_order_control(page, el, label):
    """True when this control must not be clicked (place-order, forbidden, or ambiguous French off a cart path)."""
    if el is not None and _is_place_order_el(el):
        return True
    if label and FORBIDDEN.search(label):
        return True
    if label and _CART_ONLY_FR.search(label):
        try: url = page.url or ""
        except Exception: url = ""
        if not _on_cart_path(url):
            return True
    return False
def _cart_control_ok(el):
    """Header cart control: reject add/remove/close, require a cart/bag/basket label."""
    try: text = (el.inner_text(timeout=1000) or "").strip()
    except Exception: text = ""
    aria = title = cls = ""
    try: aria = (el.get_attribute("aria-label") or "").strip()
    except Exception: pass
    try: title = (el.get_attribute("title") or "").strip()
    except Exception: pass
    try: cls = el.get_attribute("class") or ""
    except Exception: pass
    blob = " ".join(x for x in (text, aria, title, cls) if x)
    if _CART_REJECT_RX.search(blob):
        return False
    if CART_BUTTON_TEXT.match(text) or CART_BUTTON_TEXT.match(aria):
        return True
    return bool(_CART_WORD_RX.search(text) or _CART_WORD_RX.search(aria))
def _el_in_chrome(el):
    try:
        return bool(el.evaluate("e => !!(e.closest && e.closest('footer, header, nav, [role=contentinfo]'))"))
    except Exception:
        return False
def _scope_selectors(selectors, roots):
    if not roots:
        return list(selectors)
    return [f"{root} {sel}" for root in roots for sel in selectors]
def _primary_lang(lang):
    return (lang or "").lower().replace("_", "-").split("-", 1)[0]
def _explicit_lang(html="", lang=""):
    """Return (primary, explicit). explicit is True when lang= or <html lang> was set."""
    lang_l = (lang or "").lower().replace("_", "-")
    explicit = bool(lang_l)
    if not lang_l:
        m = re.search(r"(?i)<html[^>]*\blang=[\"']([a-z]{2})", html or "")
        if m:
            lang_l = m.group(1).lower()
            explicit = True
    return _primary_lang(lang_l), explicit, lang_l
def checkout_offsite(site, url, base):
    """True when checkout left the store registrable domain for a host outside the hosted-checkout allowlist."""
    landed = registrable_host(site_host(url))
    if not landed:
        return False
    origins = set()
    for raw in (base, getattr(site, "d", None), getattr(site, "_robots_host", None)):
        if not raw:
            continue
        raw_s = raw if "://" in str(raw) else "https://" + str(raw)
        reg = registrable_host(site_host(raw_s))
        if reg:
            origins.add(reg)
    if landed in origins or landed in HOSTED_CHECKOUT_DOMAINS:
        return False
    return True
def _note_guess(res):
    res["guess_loads"] = int(res.get("guess_loads") or 0) + 1
def _guess_left(res):
    return GUESS_BUDGET - int(res.get("guess_loads") or 0)
def is_square_category_path(path):
    """Square Online collection URL: /shop/<slug>/<16+ uppercase id>. Not a product."""
    return bool(SQUARE_CATEGORY_RX.search(path or ""))
def _locale_cart_path(html="", lang="", url=""):
    """Locale cart path from <html lang>, the lang argument, or page URL/text.
    Keyword guessing is skipped when lang is set outside the five non-English cart locales (including en)."""
    html_s = html or ""
    primary, explicit, lang_l = _explicit_lang(html_s, lang)
    url_l = (url or "").lower()
    for _code, path, prefixes, _words in _LOCALE_CART:
        if any(lang_l == p or lang_l.startswith(p + "-") for p in prefixes):
            return path
    for _code, path, prefixes, _words in _LOCALE_CART:
        if any(f"/{p}/" in url_l or url_l.rstrip("/").endswith("/" + p) for p in prefixes):
            return path
        if path.strip("/") and f"/{path.strip('/')}" in url_l:
            return path
    if explicit and primary not in _SUPPORTED_CART_LANGS:
        return None
    blob = (html_s + " " + url_l).lower()
    for _code, path, _prefixes, words in _LOCALE_CART:
        if any(w in blob for w in words):
            return path
    return None
def order_checkout_fallback_paths(html="", lang="", url=""):
    """Locale-first checkout paths. `/checkout/` is not a separate candidate."""
    primary, _explicit, _lang_l = _explicit_lang(html or "", lang)
    first = dict(_LOCALE_CHECKOUT).get(primary)
    if not first:
        cart = _locale_cart_path(html, lang, url)
        first = {"/winkelwagen": "/afrekenen", "/warenkorb": "/kasse", "/panier": "/commande",
                 "/carrello": "/cassa", "/carrito": "/finalizar-compra"}.get(cart)
    out, seen = [], set()
    for p in ((first,) if first else ()) + tuple(CHECKOUT_PATHS):
        if p and p not in seen:
            seen.add(p); out.append(p)
    return out
def order_cart_fallback_paths(html="", lang="", url=""):
    """Order CART_PATHS before probing. Wix, then locale, else /cart first. Deduped."""
    blob = f"{html or ''}\n{url or ''}".lower()
    if any(tok in blob for tok in _WIX_MARKERS):
        first = "/cart-page"
    else:
        first = _locale_cart_path(html, lang, url) or "/cart"
    out, seen = [], set()
    for p in (first,) + tuple(CART_PATHS):
        if p not in seen:
            seen.add(p); out.append(p)
    return out
def is_non_product_path(path):
    """Reject homepages, archive indexes, category/blog paths, info/legal pages, and Square collections."""
    p = path or ""
    if p in ("", "/"):
        return True
    if is_square_category_path(p):
        return True
    if EXCLUDE_LEAF.search(p):
        return True
    if re.search(r"(?i)/(shop|store|tienda|winkel|products|catalog|collections|merch|menu|order-online|all-products)/?$", p):
        return True
    if re.search(r"(?i)/(category|categories|product-category|collections|blog|news|tag|author|pages?)/?$", p):
        return True
    if re.search(r"(?i)/(blog|news|product-category|category)/", p):
        return True
    if re.search(r"(?i)/(about|about-us|contact|contact-us|pricing|plans|features|solutions|terms|terms-of-service|privacy|privacy-policy|faq|help|support|shipping-policy|delivery-policy|returns|refund-policy|signup|sign-up|register)(?:/|$)", p):
        return True
    return False
def nav_text_is_shop(text):
    return bool(NAV_TEXT_RX.match(re.sub(r"\s+", " ", (text or "").strip())))
def collection_links(pairs, base):
    """Same-host shop/category/nav links, plus shop./store. subdomain hops. Shop indexes first."""
    scored = []
    for href, text in pairs or []:
        if not href or not (same_site(href, base) or is_shop_subdomain(href, base)): continue
        path = urlparse(href).path or "/"
        if EXCLUDE_LEAF.search(path): continue
        if is_square_category_path(path): score = 1
        elif SHOP_HREF.search(path): score = 0
        elif CATEGORY_HREF.search(path): score = 1
        elif nav_text_is_shop(text): score = 2
        else: continue
        scored.append((score, href.split("#")[0]))
    out, seen = [], set()
    for _, u in sorted(scored, key=lambda x: (x[0], len(x[1]))):
        if u not in seen: seen.add(u); out.append(u)
    return out
def _meta_content(html, prop):
    for m in re.finditer(r"(?is)<meta\b[^>]*>", html or ""):
        tag = m.group(0)
        if re.search(rf"(?is)(?:property|name)\s*=\s*[\"']{re.escape(prop)}[\"']", tag):
            c = re.search(r"(?is)\bcontent\s*=\s*[\"']([^\"']*)[\"']", tag)
            if c: return c.group(1).strip()
    return None
def _abs_url(raw, base):
    if not isinstance(raw, str) or not raw.strip(): return None
    u = raw.strip()
    if u.startswith("//"): u = "https:" + u
    elif not u.startswith("http"): u = urljoin(base.rstrip("/") + "/", u.lstrip("/"))
    return u.split("#")[0]
def _add_product_url(out, seen, raw, base):
    u = _abs_url(raw, base)
    if not u or not same_site(u, base) or u in seen: return
    if is_non_product_path(urlparse(u).path or "/"): return
    seen.add(u); out.append(u)
def _ld_types(o):
    t = o.get("@type") if isinstance(o, dict) else None
    if isinstance(t, str): return [t.split("/")[-1].lower()]
    if isinstance(t, list): return [x.split("/")[-1].lower() for x in t if isinstance(x, str)]
    return []
def _walk_product_urls(o, base, out, seen, itemlist=False):
    if isinstance(o, list):
        for v in o: _walk_product_urls(v, base, out, seen, itemlist)
        return
    if not isinstance(o, dict): return
    types = _ld_types(o)
    is_product = any(t == "product" or t.endswith("product") for t in types)
    is_offer = any(t in ("offer", "aggregateoffer") for t in types)
    is_itemlist = itemlist or any(t == "itemlist" for t in types)
    if is_product:
        _add_product_url(out, seen, o.get("url"), base)
        me = o.get("mainEntityOfPage")
        if isinstance(me, str): _add_product_url(out, seen, me, base)
        elif isinstance(me, dict): _add_product_url(out, seen, me.get("url") or me.get("@id"), base)
    if is_offer: _add_product_url(out, seen, o.get("url"), base)
    if is_itemlist and ("listitem" in types or (not is_product and not is_offer)):
        _add_product_url(out, seen, o.get("url"), base)
    if "@graph" in o: _walk_product_urls(o["@graph"], base, out, seen, is_itemlist)
    ile = o.get("itemListElement")
    if ile is not None:
        for it in (ile if isinstance(ile, list) else [ile]):
            if isinstance(it, str): _add_product_url(out, seen, it, base)
            else: _walk_product_urls(it, base, out, seen, True)
    item = o.get("item")
    if isinstance(item, str) and is_itemlist: _add_product_url(out, seen, item, base)
    elif isinstance(item, (dict, list)): _walk_product_urls(item, base, out, seen, is_itemlist)
    if "offers" in o: _walk_product_urls(o["offers"], base, out, seen, is_itemlist)
    if "mainEntity" in o: _walk_product_urls(o["mainEntity"], base, out, seen, is_itemlist)
    for k, v in o.items():
        if k in ("@graph", "itemListElement", "item", "offers", "mainEntity", "potentialAction", "review", "aggregateRating", "brand", "manufacturer"): continue
        if isinstance(v, (dict, list)): _walk_product_urls(v, base, out, seen, is_itemlist)
def jsonld_product_urls(html, base):
    """Same-host product URLs from JSON-LD Product / ItemList / Offer and og:type=product. No network."""
    html = html or ""
    if base and "://" not in base: base = "https://" + base
    out, seen = [], set()
    og = _meta_content(html, "og:type")
    if og and og.lower().split(":")[-1] == "product":
        v = _meta_content(html, "og:url")
        if v: _add_product_url(out, seen, v, base)
        for m in re.finditer(r"(?is)<link\b[^>]*>", html):
            tag = m.group(0)
            if re.search(r"(?is)\brel\s*=\s*[\"']canonical[\"']", tag):
                h = re.search(r"(?is)\bhref\s*=\s*[\"']([^\"']+)[\"']", tag)
                if h: _add_product_url(out, seen, h.group(1), base)
    for m in re.finditer(r"(?is)<script\b[^>]*type\s*=\s*[\"']application/ld\+json[^\"']*[\"'][^>]*>(.*?)</script>", html):
        try: data = json.loads(m.group(1).strip())
        except Exception: continue
        _walk_product_urls(data, base, out, seen, False)
    return out
def sitemap_directive_urls(text, base):
    """Sitemap: directives from robots.txt, same-host only, resolved against base."""
    out = []
    for m in re.finditer(r"(?im)^[ \t]*Sitemap:\s*(\S+)", text or ""):
        u = _abs_url(m.group(1).strip(), base)
        if u and same_site(u, base) and u not in out: out.append(u)
    return out
def parse_sitemap_locs(xml):
    return [u.strip() for u in re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", xml or "")]
def is_sitemap_url(u):
    p = (urlparse(u).path or "").lower()
    return p.endswith(".xml") or p.endswith(".xml.gz")
def product_named_sitemap(u):
    return "product" in (urlparse(u).path or "").lower()
def sitemap_rank(u):
    """Prefer product sitemaps, then shop/item sitemaps. 'sitemap' must not count as 'item'."""
    p = (urlparse(u).path or "").lower()
    if "product" in p: return 0
    name = p.rsplit("/", 1)[-1]
    if re.search(r"(?:^|[-_])(?:shop|item)(?:[-_.]|$)", name) or "/shop" in p or "/item" in p: return 1
    return 2
def sitemap_leaf_urls(xml, base, from_product_sitemap=False):
    """Leaf URLs from one sitemap document. Product-named sitemaps keep non-excluded custom paths."""
    out = []
    for loc in parse_sitemap_locs(xml):
        u = _abs_url(loc, base)
        if not u or not same_site(u, base) or is_sitemap_url(u): continue
        path = urlparse(u).path or "/"
        if EXCLUDE_LEAF.search(path) or is_non_product_path(path): continue
        if from_product_sitemap or PRODUCT_HREF.search(path):
            if u not in out: out.append(u)
    return out
def sitemap_products(site, base, limit=4, robots_text=None):
    """Product URLs from robots Sitemap: directives and common sitemap paths. Respects robots and budget."""
    def get(u):
        if not site.allowed(u): return ""
        site.tick()
        try:
            r = site.ctx.request.get(u, timeout=20000)
            return r.text() if r.ok else ""
        except Exception: return ""
    if robots_text is None:
        robots_text = get(base.rstrip("/") + "/robots.txt")
    seeds = []
    for u in sitemap_directive_urls(robots_text, base) + [base.rstrip("/") + p for p in SITEMAP_SEED_PATHS]:
        if u not in seeds: seeds.append(u)
    subs, leaves, seen_fetch = [], [], set()
    def ingest(src, xml):
        prod = product_named_sitemap(src)
        for loc in parse_sitemap_locs(xml):
            u = _abs_url(loc, base)
            if not u or not same_site(u, base): continue
            if is_sitemap_url(u): subs.append(u)
            else: leaves.append((u, prod))
    for u in seeds:
        if u in seen_fetch: continue
        seen_fetch.add(u)
        xml = get(u)
        if xml: ingest(u, xml)
    ordered, seen_sub = [], set()
    for u in sorted(subs, key=sitemap_rank):
        if u not in seen_sub and u not in seen_fetch:
            seen_sub.add(u); ordered.append(u)
    for u in ordered[:limit]:
        xml = get(u)
        if xml: ingest(u, xml)
    out, seen = [], set()
    for u, from_prod in leaves:
        path = urlparse(u).path or "/"
        if EXCLUDE_LEAF.search(path) or is_non_product_path(path) or is_square_category_path(path): continue
        if not (from_prod or PRODUCT_HREF.search(path)): continue
        if not site.allowed(u) or u in seen: continue
        seen.add(u); out.append(u)
    return out
def observe_ship(html, url):
    """ship.py parsers on HTML the probe already fetched. Zero extra HTTP."""
    import ship as ship_mod
    html = html or ""
    ld = []
    try:
        for x in ship_mod.ship_from_ld(html):
            x = dict(x); x["src"] = url; x.setdefault("method", "jsonld-shippingDetails"); ld.append(x)
    except Exception: ld = []
    policy = None
    try:
        pol = ship_mod.free_min_from_home(html, ship_mod.text_of(html))
        if pol: policy = {"free_min_usd": pol[0], "q": pol[1], "method": pol[2], "url": url}
    except Exception: policy = None
    return ld, policy
def note_ship(res, html, url, home=False):
    ld, pol = observe_ship(html, url)
    if ld: res.setdefault("ship_ld", []).extend(ld)
    if home and pol: res["ship_home_policy"] = pol
def _attr(el, name):
    try: return el.get_attribute(name)
    except Exception: return None
def control_disabled(attrs):
    """Shared disabled/sold-out/FORBIDDEN skip used by swatches and safe_click."""
    attrs = attrs or {}
    if attrs.get("disabled"): return True
    if str(attrs.get("aria-disabled") or "").lower() == "true": return True
    blob = f"{attrs.get('class') or ''} {attrs.get('text') or ''}"
    if re.search(r"(?i)sold[- ]?out|out[- ]of[- ]stock|unavailable", blob): return True
    if re.search(r"(?i)(?:^|[\s_-])disabled(?:$|[\s_-])|is-disabled", attrs.get("class") or ""): return True
    if FORBIDDEN.search(attrs.get("text") or ""): return True
    return False
def swatch_skip(attrs):
    if MODAL_TRIGGER_RX.search((attrs or {}).get("text") or ""): return True
    return control_disabled(attrs)
def group_already_selected(attrs_list):
    for a in attrs_list or []:
        if str(a.get("aria-pressed") or "").lower() == "true": return True
        if str(a.get("aria-checked") or "").lower() == "true": return True
        if re.search(r"(?i)(?:^|\s)(selected|active)(?:\s|$)", a.get("class") or ""): return True
    return False
def _el_attrs(el):
    disabled = _attr(el, "disabled") is not None
    try: disabled = disabled or bool(el.evaluate("e => !!e.disabled"))
    except Exception: pass
    try: text = (el.inner_text() or "")[:80]
    except Exception: text = ""
    return {"disabled": disabled, "aria-disabled": _attr(el, "aria-disabled"), "aria-pressed": _attr(el, "aria-pressed"),
            "aria-checked": _attr(el, "aria-checked"), "class": _attr(el, "class") or "", "text": text}
def _locator_disabled(el):
    try:
        if hasattr(el, "is_enabled") and not el.is_enabled(): return True
    except Exception: pass
    try: return control_disabled(_el_attrs(el))
    except Exception: return True
def _href_allowed(site, page, el):
    href = _attr(el, "href")
    if not href or href.startswith("#") or href.lower().startswith("javascript:"): return True
    try: absu = urljoin(page.url, href)
    except Exception: return False
    return bool(site.allowed(absu))
def _click_resilient(site, page, el):
    """One polite tick, scroll, click. Overlay/detach/timeout: dismiss overlays once and retry, else skip."""
    site.tick()
    for attempt in (1, 2):
        try:
            try: el.scroll_into_view_if_needed(timeout=3000)
            except Exception: pass
            el.click(timeout=10000)
            return True
        except Budget: raise
        except Exception:
            if attempt == 1:
                dismiss_overlays(page)
                continue
            return False
    return False
def _quick_add(site, page, hop_urls):
    """Visible non-FORBIDDEN add-to-cart on a homepage or collection already visited."""
    for u in hop_urls or []:
        if not u or not site.allowed(u): continue
        try:
            if page.url.split("#")[0].rstrip("/") != u.split("#")[0].rstrip("/"):
                site.goto(page, u)
        except Budget: raise
        except Exception: continue
        c = safe_click(site, page, ATC_SEL) or role_click(site, page, "atc")
        if c: return c
    return None
def _match_selectors(site, page, selectors, limit=4):
    """First visible, allowed, non-FORBIDDEN control. Does not click."""
    for sel in selectors:
        try: loc = page.locator(sel)
        except Exception: continue
        try: n = min(loc.count(), limit)
        except Exception: n = 0
        for i in range(n):
            el = loc.nth(i)
            try:
                if not el.is_visible() or _locator_disabled(el): continue
                label = (el.inner_text(timeout=1500) or el.get_attribute("aria-label") or el.get_attribute("value") or "").strip()
                if _skip_order_control(page, el, label): continue
                if not _href_allowed(site, page, el): continue
                return sel, label[:80], el
            except Budget: raise
            except Exception: continue
    return None
def _click_drawer_checkout(site, page):
    """Click one drawer checkout control. Does not read the page after the click."""
    hit = _match_selectors(site, page, DRAWER_CHECKOUT_SEL)
    if not hit: return None
    if not _click_resilient(site, page, hit[2]): return None
    return hit[0], hit[1]
def drawer_action(site, page, skip_sel=None):
    """After add-to-cart, prefer a visible drawer checkout or view-cart link over a blind /cart navigation.
    Checkout is identified here and clicked in _consume_drawer so a stuck click is not stamped checkout.
    A selector that already stuck is not clicked again."""
    sels = [s for s in DRAWER_CHECKOUT_SEL if s != skip_sel] if skip_sel else DRAWER_CHECKOUT_SEL
    hit = _match_selectors(site, page, sels)
    if hit: return ("checkout", hit[0], hit[1])
    try:
        for sel in DRAWER_VIEW_SEL:
            try: loc = page.locator(sel)
            except Exception: continue
            try: n = min(loc.count(), 4)
            except Exception: n = 0
            for i in range(n):
                el = loc.nth(i)
                try:
                    if not el.is_visible(): continue
                    label = (el.inner_text(timeout=1500) or el.get_attribute("aria-label") or "").strip()
                    if FORBIDDEN.search(label): continue
                    href = el.get_attribute("href")
                    if not href: continue
                    absu = urljoin(page.url, href)
                    if is_asset_url(absu): continue
                    if not same_site(absu, page.url) or not site.allowed(absu): continue
                    return ("view_cart", absu, label[:80])
                except Exception: continue
    except Exception: return None
    return None
def visible_cart_url(site, page):
    """Header/drawer cart link, robots-checked, before guessing cart paths. Never an image or other asset."""
    try:
        for sel in CART_LINK_SEL:
            try: loc = page.locator(sel)
            except Exception: continue
            try: n = min(loc.count(), 6)
            except Exception: n = 0
            for i in range(n):
                el = loc.nth(i)
                try:
                    if not el.is_visible(): continue
                    label = (el.inner_text(timeout=1000) or el.get_attribute("aria-label") or "").strip()
                    if FORBIDDEN.search(label): continue
                    href = el.get_attribute("href")
                    if not href: continue
                    absu = urljoin(page.url, href)
                    if is_asset_url(absu): continue
                    if not CART_PATH_RX.search(urlparse(absu).path or ""): continue
                    if not same_site(absu, page.url) or not site.allowed(absu): continue
                    return absu
                except Exception: continue
    except Exception: return None
    return None

def looks_like_checkout(status, url, title):
    """A direct checkout URL counts only when it loaded and looks like checkout, not a 4xx/5xx or a miss."""
    if not status or status >= 400:
        return False
    return bool(re.search(r"(?i)checkout|sign|login|guest", f"{url or ''} {title or ''}"))
def cart_http_error(status):
    """HTTP >= 400 on a cart navigation must not be recorded as step_reached=cart."""
    return isinstance(status, int) and status >= 400
def _note_cart_nav(res, page, st, kind, site=None, base=None):
    res["path"].append([kind, page.url, st])
    res["cart_http"] = st
    if cart_http_error(st):
        return "http_error"
    if site is not None and not landed_ok(site, page, base, res):
        return "disallowed"
    return "cart"
def mark_cart_step(res, opened):
    """Set step_reached=cart only for a real cart page. Never on HTTP >= 400."""
    if opened != "cart":
        return False
    if cart_http_error(res.get("cart_http")):
        return False
    res["step_reached"] = "cart"
    return True
def prepare_host_robots(site, url):
    """Load a new hostname's own robots.txt and can_fetch before any navigation to it.
    A disallowed hop does not leave the previous host using the other host's rules."""
    host = site_host(url)
    if not host:
        return False
    cache = getattr(site, "_robots_by_host", None)
    if cache is None:
        cache = {}
        site._robots_by_host = cache
        cur = getattr(site, "_robots_host", None)
        if cur and getattr(site, "rp", None) is not None:
            cache[cur] = site.rp
    prev_rp, prev_host = getattr(site, "rp", None), getattr(site, "_robots_host", None)
    if host not in cache:
        parsed = urlparse(url)
        origin = f"{parsed.scheme or 'https'}://{parsed.netloc}"
        tick = getattr(site, "tick", None)
        if tick:
            tick()
        rp, _info = crawl.load_robots(site.ctx, origin)
        cache[host] = rp
    site.rp = cache[host]
    site._robots_host = host
    ok = bool(site.allowed(url))
    if not ok and prev_host and prev_host != host:
        site.rp = prev_rp
        site._robots_host = prev_host
    return ok
def open_cart_button(site, page):
    """Click one visible non-FORBIDDEN header cart <button>. Returns True if a click landed."""
    try:
        for sel in CART_BUTTON_SEL:
            try: loc = page.locator(sel)
            except Exception: continue
            try: n = min(loc.count(), 4)
            except Exception: n = 0
            for i in range(n):
                el = loc.nth(i)
                try:
                    if not el.is_visible() or _locator_disabled(el): continue
                    if not _cart_control_ok(el): continue
                    if not _click_resilient(site, page, el): continue
                    return True
                except Budget: raise
                except Exception: continue
        try: buttons = page.query_selector_all("button:visible")[:30]
        except Exception: buttons = []
        for el in buttons:
            try:
                if not el.is_visible(): continue
                label = (el.inner_text(timeout=1000) or el.get_attribute("aria-label") or "").strip()
                if not _cart_control_ok(el): continue
                if _locator_disabled(el): continue
                if not _click_resilient(site, page, el): continue
                return True
            except Budget: raise
            except Exception: continue
    except Budget: raise
    except Exception: return False
    return False
def _page_locale_bits(page, site=None):
    html, lang, url = "", "", ""
    try: url = page.url or ""
    except Exception: url = ""
    if site is not None and url and not site.allowed(url):
        return "", "", url
    try: html = page.content() or ""
    except Exception: html = ""
    if not isinstance(html, str): html = ""
    try:
        got = page.evaluate("() => document.documentElement.lang || ''")
        if isinstance(got, str): lang = got
    except Exception: lang = ""
    return html, lang, url
def _checkout_evidence(page):
    """'yes' if real checkout fields or a payment container are visible, 'no' if queried and empty, 'unknown' if the page cannot be queried."""
    try: fields = checkout_fields(page)
    except Exception: return "unknown"
    try: ptext = payment_text(page)
    except Exception: ptext = ""
    return "yes" if (fields or ptext) else "no"
def _save_express(page, res, roots=None):
    if res.get("cart_methods"): return
    try: found = extract_cart_express_methods(page, roots=roots)
    except Exception: found = []
    if found: res["cart_methods"] = found
def check_landed_url(site, url, base=None):
    """Validate the URL the browser actually landed on. Returns ok, offsite, or disallowed.
    Call before networkidle, dismiss clicks, title, or body reads. Does not write res."""
    if not base:
        base = getattr(site, "base", None) or (f"https://{site.d}" if getattr(site, "d", None) else "")
    url = url or ""
    if checkout_offsite(site, url, base):
        return "offsite"
    host = site_host(url)
    loaded = getattr(site, "_robots_host", None)
    # A known previous host that does not match the landing must use that landing's own robots.
    if host and loaded and host != loaded:
        try: prepared = bool(prepare_host_robots(site, url))
        except Exception: prepared = False
        if not prepared:
            return "disallowed"
    try: allowed = bool(site.allowed(url))
    except Exception: allowed = False
    if not allowed:
        return "disallowed"
    return "ok"
def landed_ok(site, page, base, res):
    """Robots (and offsite) check for where the browser actually is. Call after every goto/click/wait, before any read."""
    try: url = page.url or ""
    except Exception:
        return False
    status = check_landed_url(site, url, base)
    if status == "offsite":
        res.update(step_reached="checkout_offsite", n=f"checkout moved offsite: {site_host(url)}; stopped")
        return False
    if status == "disallowed":
        abort_disallowed_checkout(site, page, base, res)
        return False
    return True
def page_looks_like_checkout(page):
    """True when the landed page is already a checkout (path, #place_order, or WooCommerce checkout form)."""
    try: url = page.url or ""
    except Exception: url = ""
    if _is_checkout_path(url):
        return True
    try:
        qs = getattr(page, "query_selector", None)
        if qs and qs("#place_order, .woocommerce-checkout"):
            return True
    except Exception:
        pass
    return False
def _cart_candidate_ok(page):
    """Accept a guessed cart only when the landed path is a cart path and the page is not a soft 404."""
    if not _on_cart_path(getattr(page, "url", "") or ""):
        return False
    try: title = page.title() or ""
    except Exception: title = ""
    try: body = (page.inner_text("body") or "")[:2000]
    except Exception: body = ""
    if _SOFT_404_RX.search(f"{title}\n{body}"):
        return False
    return True
def capture_allowed_cart_express(site, page, base, res):
    """When checkout is robots-disallowed before /cart was loaded, read express buttons on allowed /cart only.
    Never reads the disallowed checkout URL."""
    if res.get("cart_methods") or res.get("cart_http") is not None: return
    cart = (base or "").rstrip("/") + "/cart"
    if is_asset_url(cart) or not site.allowed(cart): return
    st = site.goto(page, cart)
    try: landed = page.url or ""
    except Exception: landed = ""
    res["path"].append(["cart_express_fallback", landed, st])
    res["cart_http"] = st
    # Stripe, Shop Pay, and any other host are not an allowed cart. Do not parse, and do not recurse into abort.
    if not _on_shop_host(site, landed, base) or check_landed_url(site, landed, base) != "ok":
        return
    if isinstance(st, int) and st >= 400: return
    _save_express(page, res)
    try: res["landed_cart"] = landed_cost(page.inner_text("body"))
    except Exception: pass
def abort_disallowed_checkout(site, page, base, res):
    try: raw = page.url or ""
    except Exception: raw = ""
    bad = _redact_url_for_note(raw)
    if _on_cart_path(raw):
        res.update(step_reached="cart_disallowed", n=f"cart URL disallowed by robots: {bad}; not read")
    else:
        res.update(step_reached="checkout_disallowed", n=f"checkout URL disallowed by robots: {bad}; not read")
    capture_allowed_cart_express(site, page, base, res)
    return "disallowed"
def wait_nav_settle(page, timeout_ms=2500):
    """Brief navigation / checkout DOM settle. Never exceeds timeout_ms."""
    try: page.wait_for_load_state("networkidle", timeout=timeout_ms)
    except Exception: pass
def wait_atc_settle(page, timeout_ms=2500):
    """WooCommerce AJAX add-to-cart: wait for the cart XHR or a cart-specific UI signal, not a cookie dialog."""
    deadline = time.time() + timeout_ms / 1000.0
    try:
        remain = max(1, int((deadline - time.time()) * 1000))
        page.wait_for_response(lambda r: "wc-ajax=add_to_cart" in (getattr(r, "url", "") or "") or "/cart/add" in (getattr(r, "url", "") or ""), timeout=min(timeout_ms, remain))
    except Exception: pass
    remain = int((deadline - time.time()) * 1000)
    if remain <= 0: return
    try:
        page.wait_for_selector(".added_to_cart, .woocommerce-message, [class*=cart-drawer i]:visible", timeout=remain)
    except Exception: pass
def wait_spa_checkout(page, timeout_ms=3000):
    """SPA/React checkout fields often appear after domcontentloaded."""
    deadline = time.time() + timeout_ms / 1000.0
    try:
        remain = max(1, int((deadline - time.time()) * 1000))
        page.wait_for_load_state("networkidle", timeout=min(timeout_ms, remain))
    except Exception: pass
    remain = int((deadline - time.time()) * 1000)
    if remain <= 0: return
    try:
        page.wait_for_selector("input:visible, #payment, .wc_payment_methods, iframe[src*=stripe], iframe[src*=paypal]", timeout=remain)
    except Exception: pass
def _consume_drawer(site, page, base, res, drawer):
    if drawer and drawer[0] == "checkout":
        try: before_url = page.url or ""
        except Exception: before_url = ""
        if not site.allowed(before_url):
            return abort_disallowed_checkout(site, page, base, res)
        _save_express(page, res, roots=DRAWER_ROOTS)
        if not _click_drawer_checkout(site, page):
            return None
        try:
            page.wait_for_url(lambda u: u != before_url, wait_until="commit", timeout=5000)
        except Exception:
            pass
        if not landed_ok(site, page, base, res):
            return "disallowed"
        try: now = page.url or ""
        except Exception: now = before_url
        moved_to_checkout = _is_checkout_path(now) and _norm_path(now) != _norm_path(before_url)
        if not moved_to_checkout:
            evidence = _checkout_evidence(page)
            if evidence != "yes":
                res["stuck_drawer"] = drawer[1]
                return None
        res["path"].append(["drawer_checkout", drawer[1], drawer[2], page.url])
        return "checkout"
    if drawer and drawer[0] == "view_cart" and not is_asset_url(drawer[1]) and site.allowed(drawer[1]):
        try:
            st = site.goto(page, drawer[1])
        except Budget:
            raise
        except Exception:
            return None
        return _note_cart_nav(res, page, st, "drawer_cart", site, base)
    return None
def _open_cart_fallbacks(site, page, base, res):
    """Try up to 4 robots-allowed cart paths, sharing the guess budget. 404/410 and soft-404 continue; <400 cart path is a cart; 401/403/429/5xx stop."""
    html, lang, url = _page_locale_bits(page, site)
    ordered = order_cart_fallback_paths(html=html, lang=lang, url=url)
    tried, any_allowed, budget_hit = 0, False, False
    for p in ordered:
        if tried >= CART_FALLBACK_LIMIT:
            break
        if _guess_left(res) <= 0:
            budget_hit = True
            break
        target = base + p
        if is_asset_url(target) or not site.allowed(target): continue
        any_allowed = True
        tried += 1
        _note_guess(res)
        try:
            st = site.goto(page, target)
        except Budget:
            raise
        except Exception:
            res["path"].append(["cart", target, "error"])
            continue
        res["path"].append(["cart", page.url, st])
        res["cart_http"] = st
        if st in (404, 410): continue
        if isinstance(st, int) and st >= 400: return "http_error"
        if not landed_ok(site, page, base, res):
            return "disallowed"
        if not _cart_candidate_ok(page):
            continue
        return "cart"
    if not any_allowed and not budget_hit:
        res.update(n="robots disallows cart paths; stopped", shot=site.shot(page, "cart")); res["robots_stop"] = "/cart"
        return None
    return "http_error"
def _drawer_action(site, page, res):
    """Call drawer_action, passing a stuck selector when the callee accepts it."""
    skip = res.get("stuck_drawer")
    try:
        params = inspect.signature(drawer_action).parameters
        accepts = "skip_sel" in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    except (TypeError, ValueError):
        accepts = False
    if accepts:
        return drawer_action(site, page, skip_sel=skip)
    action = drawer_action(site, page)
    if action and skip and action[0] == "checkout" and len(action) > 1 and action[1] == skip:
        return None
    return action
def open_allowed_cart(site, page, base, res):
    """After add-to-cart: drawer, header cart link, header cart button, then cart paths.
    site.allowed(url) is checked for that candidate immediately before navigation. A disallowed
    /checkout or /checkouts/ never aborts an allowed drawer, header link, or cart path.
    Asset URLs are never treated as a cart. A 404/410 on a guessed path tries the next candidate.
    Returns 'checkout', 'cart', 'http_error', 'disallowed', or None (every cart URL disallowed).
    HTTP >= 400 is 'http_error' and must not become step_reached=cart."""
    try: cur = page.url or ""
    except Exception: cur = ""
    if cur and not site.allowed(cur):
        return abort_disallowed_checkout(site, page, base, res)
    try: page.wait_for_load_state("networkidle", timeout=1500)
    except Exception: pass
    opened = _consume_drawer(site, page, base, res, _drawer_action(site, page, res))
    if opened: return opened
    if not CART_URL_RX.search(_path_only(page.url)):
        cart = visible_cart_url(site, page)
        if cart and (is_asset_url(cart) or not site.allowed(cart)):
            cart = None
        if not cart and open_cart_button(site, page):
            time.sleep(0.8)
            opened = _consume_drawer(site, page, base, res, _drawer_action(site, page, res))
            if opened: return opened
            cart = visible_cart_url(site, page)
            if cart and (is_asset_url(cart) or not site.allowed(cart)):
                cart = None
        if cart and site.allowed(cart) and not is_asset_url(cart):
            try:
                st = site.goto(page, cart)
            except Budget:
                raise
            except Exception:
                return _open_cart_fallbacks(site, page, base, res)
            return _note_cart_nav(res, page, st, "cart", site, base)
        return _open_cart_fallbacks(site, page, base, res)
    return "cart"
def tick_cart_terms(page):
    """Check a visible unchecked Terms checkbox. Ignore newsletter, marketing, and account boxes."""
    try: boxes = page.query_selector_all("input[type=checkbox]:visible")[:12]
    except Exception: return False
    for el in boxes:
        try:
            if el.evaluate("e => !!e.checked"): continue
            blob = el.evaluate("""e => {
                const bits = [e.name, e.id, e.getAttribute('aria-label'), e.value];
                const lab = e.closest && e.closest('label');
                if (lab) bits.push(lab.innerText);
                else if (e.id) {
                    const l = document.querySelector('label[for="'+CSS.escape(e.id)+'"]');
                    if (l) bits.push(l.innerText);
                }
                const p = e.parentElement;
                if (p) bits.push((p.innerText || '').slice(0, 240));
                return bits.filter(Boolean).join(' ');
            }""") or ""
            if TERMS_SKIP_RX.search(blob) or not TERMS_RX.search(blob): continue
            if FORBIDDEN.search(blob) and re.search(r"(?i)subscribe|sign ?in|log ?in|create account|register", blob): continue
            try: el.check(timeout=3000)
            except Exception: el.click(timeout=3000)
            return True
        except Exception: continue
    return False
def extract_cart_express_methods(page, roots=None):
    """Express-checkout buttons/containers. Optional drawer roots. Footer/header/nav icons are ignored."""
    blobs = []
    selectors = _scope_selectors(EXPRESS_METHOD_SELS, roots)
    try:
        for sel in selectors:
            try: loc = page.locator(sel)
            except Exception: continue
            try: n = min(loc.count(), 6)
            except Exception: n = 0
            for i in range(n):
                el = loc.nth(i)
                try:
                    if hasattr(el, "is_visible") and not el.is_visible(): continue
                except Exception: pass
                if _el_in_chrome(el): continue
                parts = []
                for attr in ("aria-label", "title", "alt", "src", "name", "value"):
                    try: v = el.get_attribute(attr)
                    except Exception: v = None
                    if v: parts.append(v)
                try:
                    t = el.inner_text(timeout=1000)
                    if t: parts.append(t[:200])
                except Exception: pass
                if parts: blobs.append(" ".join(parts))
    except Exception: return []
    return find_methods("\n".join(blobs))
def checkout_transition_ok(page, text=None):
    """True when checkout left the cart, or a real payment/checkout form is open.
    Staying on a cart path (including localized carts) is not checkout just because body text mentions payment."""
    try: url = page.url or ""
    except Exception: url = ""
    on_cart = _on_cart_path(url)
    if not on_cart:
        return True
    try: fields = checkout_fields(page)
    except Exception: fields = []
    if fields: return True
    try: ptext = payment_text(page)
    except Exception: ptext = ""
    if ptext: return True
    return False
def note_checkout_click(res, page, text=None):
    """False when Checkout left the browser on an unchanged cart with no payment form (do not promote)."""
    if checkout_transition_ok(page, text=text):
        return True
    res["n"] = res.get("n") or "checkout click stayed on cart"
    res["btc_offered"] = "unknown"
    return False
def promote_payment_methods(res, text, fields):
    """Dedicated payment container + >=1 method promotes; body text keeps the stricter >=2 guard."""
    methods = res.get("methods") or []
    if not methods:
        return False
    codes = {m["c"] for m in methods}
    src = res.get("pay_text_src")
    if src == "payment-container" and len(codes) >= 1:
        res.update(step_reached="payment_methods", pm_visible="yes")
        return True
    if src == "body" and (not fields or (PAY_SCREEN_RX.search(text or "") and len(codes) >= 2)):
        res.update(step_reached="payment_methods", pm_visible="yes")
        return True
    if src not in ("payment-container", "body") and methods and (not fields or (PAY_SCREEN_RX.search(text or "") and len(codes) >= 2)):
        res.update(step_reached="payment_methods", pm_visible="yes")
        return True
    return False
def direct_checkout_fallback(site, page, base, res):
    """Try up to 3 locale-ordered checkout paths, sharing the guess budget. Skip a robots-disallowed URL.
    Stop on 401/403/429. An allowed miss does not stop the search. Never fetches a disallowed URL."""
    html, lang, url = _page_locale_bits(page, site)
    ordered = order_checkout_fallback_paths(html=html, lang=lang, url=url)
    tried = 0
    for p in ordered:
        if tried >= CHECKOUT_FALLBACK_LIMIT or _guess_left(res) <= 0:
            break
        target = base + p
        if not site.allowed(target):
            continue
        tried += 1
        _note_guess(res)
        try:
            st = site.goto(page, target)
        except Budget:
            raise
        except Exception:
            res["path"].append(["checkout_direct", target, "error"])
            continue
        res["path"].append(["checkout_direct", page.url, st])
        if st in (401, 403, 429):
            return None
        if not landed_ok(site, page, base, res):
            return None
        try: title = page.title()
        except Exception: title = ""
        if looks_like_checkout(st, page.url, title):
            return ("direct", p)
    return None

def visible_fields(page):
    return page.eval_on_selector_all("input:visible,select:visible,textarea:visible",
        "els => els.filter(e => !['hidden','submit','button','checkbox','radio'].includes(e.type)).map(e => [e.name,e.id,e.autocomplete,e.placeholder,e.getAttribute('aria-label')].filter(Boolean).join(' '))")

_CHECKOUT_FIELDS_JS = """els => els.filter(e => !['hidden','submit','button','checkbox','radio'].includes((e.type || '').toLowerCase())).map(e => ({
  desc: [e.name, e.id, e.autocomplete, e.placeholder, e.getAttribute('aria-label')].filter(Boolean).join(' '),
  autocomplete: e.getAttribute('autocomplete') || '',
  chrome: !!(e.closest && e.closest('header, footer, nav, [role=search], form[action*=search], form[action*=subscribe], .product-form, form[action*="/cart/add"], [class*=cart i]'))
}))"""
def _field_row(row):
    if isinstance(row, str):
        return row, "", False
    if isinstance(row, (list, tuple)):
        return " ".join(str(x) for x in row if x), "", False
    if isinstance(row, dict):
        return row.get("desc") or "", row.get("autocomplete") or "", bool(row.get("chrome"))
    return "", "", False
def checkout_fields(page):
    """Visible contact/address inputs outside chrome, search, subscribe, product, and cart forms."""
    rows = page.eval_on_selector_all("input:visible,select:visible,textarea:visible", _CHECKOUT_FIELDS_JS)
    out = []
    for row in rows or []:
        desc, ac, chrome = _field_row(row)
        if chrome:
            continue
        kind = field_kind(desc) or ""
        ac_hit = bool(_CHECKOUT_AUTOCOMPLETE_RX.search(ac or ""))
        if kind in ("email", "first", "last", "name") or kind.startswith("addr:") or ac_hit:
            out.append(desc or ac)
    return out
def _checkout_surface(page):
    text = page.inner_text("body"); html = page.content()
    try: frames = [f.url for f in page.frames]
    except Exception: frames = []
    try:
        extra = page.eval_on_selector_all("script[src],a[href],form[action]", "els => els.map(e => e.src || e.href || e.action)") or []
    except Exception:
        extra = []
    hosts = [urlparse(u).netloc for u in frames + list(extra)]
    fields = visible_fields(page)
    return text, html, frames, hosts, fields
def settle_checkout_reads(site, page, base, res):
    """Read checkout DOM only after a robots recheck, and again after SPA settle."""
    if not landed_ok(site, page, base, res):
        return None
    text, html, frames, hosts, fields = _checkout_surface(page)
    if not fields and not payment_text(page):
        wait_spa_checkout(page, 3000)
        if not landed_ok(site, page, base, res):
            return None
        text, html, frames, hosts, fields = _checkout_surface(page)
    return text, html, frames, hosts, fields
def _reload_cart(site, page, base, res):
    """Reload the current cart URL. Returns 'ok', 'http_error', 'disallowed', or None if not a cart."""
    try: reload_url = page.url or ""
    except Exception: reload_url = ""
    if not (_on_cart_path(reload_url) and site.allowed(reload_url)):
        return None
    try:
        st = site.goto(page, reload_url)
    except Budget:
        raise
    except Exception:
        return None
    res["path"].append(["cart_reload", page.url, st])
    res["cart_http"] = st
    if not landed_ok(site, page, base, res):
        return "disallowed"
    if cart_http_error(st):
        return "http_error"
    return "ok"

def probe(browser, d, tos, out_dir):
    res = {"d": d, "ts": crawl.now(), "ua": crawl.UA, "vantage": crawl.VANTAGE, "step_reached": None, "pm_visible": None,
           "methods": [], "processors": [], "btc_offered": "unknown", "privacy": [], "shot": None, "loads": 0, "n": None, "path": [],
           "guess_loads": 0}
    t = tos.get(d) or {}
    if t.get("tos") == "bans-automation":
        res.update(step_reached="skipped", n="tos bans automation", tos_url=t.get("url")); return res
    ctx = browser.new_context(user_agent=crawl.UA, viewport={"width": 1280, "height": 1600})
    import order_guard; order_guard.install(ctx)   # G4: abort order/payment POSTs
    base = "https://" + (d if d.count(".") > 1 else "www." + d)
    try:
        rp, rinfo = crawl.load_robots(ctx, base)
        if rinfo["status"] != 200 and not (isinstance(rinfo["status"], int) and 400 <= rinfo["status"] < 500 and rinfo["status"] not in (401, 403)):
            res.update(step_reached="skipped", n=f"robots.txt {rinfo['status']}"); return res
        site = Site(d, ctx, rp, os.path.join(out_dir, "checkout-shots"))
        site.loads = 1   # robots.txt
        site.base = base
        site._robots_host = site_host(base)
        if site._robots_host:
            site._origin_hosts = {site._robots_host}
        if not site.allowed(base + "/"):
            res.update(step_reached="skipped", n="robots disallows /"); return res
        page = ctx.new_page()
        try:
            st = site.goto(page, base + "/"); res["path"].append(["home", page.url, st])
            wall = crawl.detect_wall(page, st, page.title(), page.content())
            if wall: res.update(step_reached="home_blocked", n=f"wall {wall}", shot=site.shot(page, "blocked")); return res
            res["step_reached"] = "home"
            base = _set_site_base(site, page.url) or base
            try: home_html = page.content()
            except Exception: home_html = ""
            note_ship(res, home_html, page.url, home=True)
            hop_urls = [page.url]
            if site_host(page.url) != getattr(site, "_robots_host", None):
                if not prepare_host_robots(site, page.url):
                    res.update(step_reached="skipped", n="robots disallows landed host"); return res
            hrefs = page.eval_on_selector_all("a[href]", "els => els.map(e => e.href)")
            try: nav_pairs = page.eval_on_selector_all("a[href]", "els => els.map(e => [e.href, ((e.innerText||'')+' '+(e.getAttribute('aria-label')||'')).replace(/\\s+/g,' ').trim()])")
            except Exception: nav_pairs = [(h, "") for h in hrefs]
            def _cap(urls):
                out, seen = [], set()
                for u in urls or []:
                    if not u or u in seen: continue
                    if is_non_product_path(urlparse(u).path or "/"): continue
                    seen.add(u); out.append(u)
                    if len(out) >= 3: break
                return out
            def _href_products(links, origin):
                out = []
                for h in links or []:
                    if not h: continue
                    path = urlparse(h).path or "/"
                    if is_non_product_path(path) or is_square_category_path(path) or not PRODUCT_HREF.search(path): continue
                    if not (same_site(h, origin) or is_shop_subdomain(h, origin)): continue
                    if same_site(h, origin) and not site.allowed(h): continue
                    out.append(h.split("#")[0])
                return rank_products(out)
            cands, src = [], None
            shop = [u for u in (shopify_cheapest_candidates(site, base, limit=3) or []) if site.allowed(u)]
            if shop:
                cands, src = _cap(shop), "shopify"
            if not cands:
                hp = _href_products(hrefs, page.url)
                if hp:
                    cands, src = _cap(hp), "href"
            if not cands:
                jld = rank_products([u for u in jsonld_product_urls(home_html, base) if site.allowed(u)])
                if jld:
                    cands, src = _cap(jld), "jsonld"; res["path"].append(["jsonld", cands[0]])
            if not cands:
                sm = [u for u in sitemap_products(site, base) if site.allowed(u)]
                res["sitemap_products"] = len(sm)
                if sm:
                    cands, src = _cap(sm), "sitemap"; res["path"].append(["sitemap", cands[0]])
            if not cands:   # product tiles with a visible price (currency symbol or code)
                pl = [h for h in price_links(page) if site.allowed(h) and not is_non_product_path(urlparse(h).path or "/")]
                if pl:
                    cands, src = _cap(pl), "price_tile"; res["path"].append(["price_tile", cands[0]])
            if not cands:   # up to 2 collection/shop hops, including shop./store. subdomains (own robots.txt first)
                seen_hops = set(hop_urls)
                for _hop in range(2):
                    cols = [u for u in collection_links(nav_pairs, page.url) if u not in seen_hops]
                    hopped = False
                    for cat in cols:
                        seen_hops.add(cat)
                        if site_host(cat) != getattr(site, "_robots_host", None):
                            if not prepare_host_robots(site, cat): continue
                        elif not site.allowed(cat):
                            continue
                        st = site.goto(page, cat); res["path"].append(["collection", page.url, st]); hop_urls.append(page.url)
                        hopped = True
                        break
                    if not hopped: break
                    if crawl.detect_wall(page, st, page.title(), page.content()): break
                    try: hop_html = page.content()
                    except Exception: hop_html = ""
                    hrefs = page.eval_on_selector_all("a[href]", "els => els.map(e => e.href)")
                    try: nav_pairs = page.eval_on_selector_all("a[href]", "els => els.map(e => [e.href, ((e.innerText||'')+' '+(e.getAttribute('aria-label')||'')).replace(/\\s+/g,' ').trim()])")
                    except Exception: nav_pairs = [(h, "") for h in hrefs]
                    jld = rank_products([u for u in jsonld_product_urls(hop_html, page.url) if site.allowed(u)])
                    pl = ([h for h in price_links(page) if site.allowed(h) and not is_non_product_path(urlparse(h).path or "/")]
                          or jld
                          or _href_products(hrefs, page.url))
                    if pl:
                        cands, src = _cap(pl), "collection"; break
                    base = _set_site_base(site, page.url) or base
            cands = _cap(list(cands) + _href_products(hrefs, page.url))
            if src: res["product_source"] = src
            c = None
            if not cands:
                c = _quick_add(site, page, hop_urls)
                if not c:
                    res.update(n="no product link found", shot=site.shot(page, "home")); return res
            else:
                fail_shot = None
                for purl in cands[:3]:
                    if not prepare_host_robots(site, purl):
                        res["n"] = "product page disallowed by robots"; continue
                    st = site.goto(page, purl); res["path"].append(["product", page.url, st]); res["step_reached"] = "product"
                    if crawl.detect_wall(page, st, page.title(), page.content()) or (st and st in (401, 403, 429)):
                        res.update(step_reached="product_blocked", n=f"product page HTTP {st}", shot=site.shot(page, "blocked")); return res
                    try: note_ship(res, page.content(), page.url, home=False)
                    except Exception: pass
                    res["variants"] = choose_variants(page)
                    c = safe_click(site, page, ATC_SEL) or role_click(site, page, "atc")
                    if c: break
                    fail_shot = site.shot(page, "product")
                if not c:
                    if not fail_shot:
                        fail_shot = site.shot(page, "product")
                    c = _quick_add(site, page, hop_urls)
                if not c:
                    res.update(n="no add-to-cart button (or out of stock)", shot=fail_shot); return res
            res["path"].append(["add_to_cart", c[0], c[1]]); res["step_reached"] = "added_to_cart"
            wait_atc_settle(page, 2500)
            opened = open_allowed_cart(site, page, base, res)
            if opened == "disallowed":
                return res
            if opened == "http_error" or cart_http_error(res.get("cart_http")):
                res.update(n=f"cart HTTP {res.get('cart_http')}", shot=site.shot(page, "cart")); return res
            if not opened:
                return res
            if opened != "checkout":
                if not landed_ok(site, page, base, res):
                    return res
                try: body = page.inner_text("body")
                except Exception: body = ""
                if EMPTY_CART.search(body):
                    res.update(n="add-to-cart click did not register (cart empty)", shot=site.shot(page, "cart")); return res
                if not mark_cart_step(res, opened):
                    res.update(n=f"cart HTTP {res.get('cart_http')}", shot=site.shot(page, "cart")); return res
                try: res["landed_cart"] = landed_cost(page.inner_text("body"))
                except Exception: pass
                if tick_cart_terms(page):
                    res["path"].append(["cart_terms", "checked"])
                express = extract_cart_express_methods(page)
                if express:
                    res["cart_methods"] = express
                if page_looks_like_checkout(page):
                    c = ("already_checkout", _path_only(page.url))
                    res["path"].append(["checkout_already", page.url])
                else:
                    c = safe_click(site, page, CHECKOUT_SEL) or role_click(site, page, "checkout")
                    if not c:
                        reloaded = _reload_cart(site, page, base, res)
                        if reloaded == "disallowed":
                            return res
                        if reloaded == "http_error":
                            res.update(n=f"cart HTTP {res.get('cart_http')}", shot=site.shot(page, "cart")); return res
                        if reloaded == "ok":
                            if page_looks_like_checkout(page):
                                c = ("already_checkout", _path_only(page.url))
                                res["path"].append(["checkout_already", page.url])
                            else:
                                c = safe_click(site, page, CHECKOUT_SEL) or role_click(site, page, "checkout")
                    if not c:
                        c = direct_checkout_fallback(site, page, base, res)
                    if not c: res.update(n="no checkout button", shot=site.shot(page, "cart")); return res
                    res["path"].append(["checkout_click", c[0], c[1], page.url])
                    if not landed_ok(site, page, base, res):
                        return res
                    try: hopped = page.inner_text("body")
                    except Exception: hopped = ""
                    if not note_checkout_click(res, page, hopped):
                        return res
            surface = settle_checkout_reads(site, page, base, res)
            if surface is None:
                return res
            text, html, frames, hosts, fields = surface
            res["step_reached"] = "checkout"
            if GUEST_TEXT.search(text):
                res["guest_seen"] = GUEST_TEXT.search(text).group(0)
                if not landed_ok(site, page, base, res):
                    return res
                g = role_click(site, page, "guest")
                if g:
                    res["path"].append(["guest_click", g[0], g[1], urlparse(page.url).path])
                    if not landed_ok(site, page, base, res):
                        return res
                    text = page.inner_text("body"); html = page.content(); frames = [f.url for f in page.frames]
                    fields = visible_fields(page)
            if page.query_selector("input[type=password]:visible") and not re.search(r"(?i)guest|continue without|checkout as guest|express checkout", text):
                res.update(step_reached="login_required", shot=site.shot(page, "checkout")); return res
            res["landed_checkout"] = landed_cost(text)
            ptext = payment_text(page); res["pay_text_src"] = "payment-container" if ptext else "body"
            res["methods"] = find_methods(ptext or text)
            for fr in page.frames:   # card fields usually live in processor iframes (Stripe, Braintree...)
                if re.search(r"js\.stripe\.com|braintree|adyen|squareup", fr.url or ""):
                    try: ftxt = fr.inner_text("body")
                    except Exception: ftxt = ""
                    for m in find_methods(ftxt):
                        if m["c"] not in {x["c"] for x in res["methods"]}:
                            res["methods"].append(dict(m, ev=f"[iframe {urlparse(fr.url).netloc}] " + m["ev"]))
            res["processor_urls"] = processor_urls(page)
            hosts = hosts + [urlparse(u).netloc for u in res["processor_urls"]]
            res["processors"] = find_processors(html + " " + " ".join(frames + res["processor_urls"]), d, hosts)
            if not promote_payment_methods(res, text, fields):
                gate = classify_gate(fields)
                cfg = load_local_cfg()
                for _ in range(2):   # contact step, then (if configured) address step
                    if gate not in ("after_contact_form", "after_address"): break
                    if phone_required(page): gate = "after_phone"; break
                    if not landed_ok(site, page, base, res):
                        return res
                    plan = contact_plan(fields, d, cfg)
                    if not plan: break
                    filled = fill_contact(page, plan); res.setdefault("contact_filled", []).extend(filled)
                    c = safe_click(site, page, CONTINUE_SEL) if filled else None
                    if not c: break
                    res["path"].append(["continue", c[0], c[1], urlparse(page.url).path])
                    if not landed_ok(site, page, base, res):
                        return res
                    res["step_reached"] = "after_address" if any(x["kind"].startswith("addr:") for x in filled) else "after_contact"
                    text = page.inner_text("body"); html = page.content(); frames = [f.url for f in page.frames]
                    fields = visible_fields(page); gate = classify_gate(fields)
                    ptext = payment_text(page)
                    res["pay_text_src"] = "payment-container" if ptext else "body"
                    res["methods"] = find_methods(ptext or text)
                    res["processors"] = find_processors(html + " " + " ".join(frames), d, hosts)
                    if promote_payment_methods(res, text, fields):
                        break
                    if res["methods"] and gate is None:
                        res.update(step_reached="payment_methods", pm_visible="yes"); break
                if res.get("pm_visible") != "yes":
                    if phone_required(page): gate = "after_phone"
                    res["pm_visible"] = gate or "unknown"
            res["fields_seen"] = fields[:20]
            res["landed_final"] = landed_cost(page.inner_text("body"))
            res["checkout_pages"] = 1 + sum(1 for x in res["path"] if x[0] in ("continue", "guest_click"))
            res["btc_offered"] = btc_offered(res["methods"], res["processors"], res["step_reached"])
            res["privacy"] = privacy_hints(res["methods"], res["processors"], text, guest_reached=True)
            res["shot"] = site.shot(page, "checkout")
            return res
        except Budget:
            res["n"] = f"page budget {MAX_LOADS} reached"; return res
        except Exception as e:
            res["n"] = f"error {type(e).__name__}: {str(e)[:160]}"; return res
        finally:
            res["loads"] = site.loads
    finally:
        ctx.close()

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only"); ap.add_argument("--candidates"); ap.add_argument("--records")
    ap.add_argument("--out", default=os.path.join(HERE, "out", "checkout.jsonl"))
    a = ap.parse_args()
    sites = a.only.split(",") if a.only else [l.strip() for l in open(a.candidates) if l.strip() and not l.startswith("#")]
    tos = crawl.load_tos(os.path.join(HERE, "out", "tos.jsonl")) if os.path.exists(os.path.join(HERE, "out", "tos.jsonl")) else {}
    if a.records:   # ToS verdicts from the current signed records (bans-automation -> skip)
        for l in open(a.records):
            r = json.loads(json.loads(l)["content"]) if '"content"' in l[:200] else json.loads(l)
            if r.get("tos") == "bans-automation" or r.get("status") == "blocked-tos": tos[r["d"]] = {"tos": "bans-automation", "url": r.get("tos_url")}
    os.makedirs(os.path.join(HERE, "out", "checkout-shots"), exist_ok=True)
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        with open(a.out, "a") as out:
            for d in sites:
                r = probe(b, d, tos, os.path.join(HERE, "out"))
                out.write(json.dumps(redact(r)) + "\n"); out.flush()  # R-C-006: redact at write time
                print(f"{d}: guest={r.get('guest_seen')} step={r['step_reached']} pm={r['pm_visible']} btc={r['btc_offered']} methods={[m['c'] for m in r['methods']]} loads={r['loads']} n={r['n']}")
        b.close()

if __name__ == "__main__": main()
