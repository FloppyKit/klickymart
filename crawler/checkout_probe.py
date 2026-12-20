#!/usr/bin/env python3
"""Guest checkout probe: add one cheap in-stock item to cart, go to checkout ONLY up to the payment-method screen,
record offered methods, stop. Never submits an order, never logs in or creates an account, never types personal data.
Usage: checkout_probe.py --only a.com,b.com [--out out/checkout.jsonl]   |   checkout_probe.py --candidates out/btc-candidates.txt
Reuses crawl.py's UA, robots and wall helpers by import (their behavior is unchanged)."""
import argparse, json, os, re, sys, time
from urllib.parse import urljoin, urlparse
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
FORBIDDEN = re.compile(r"(?i)place (your )?order|complete (order|purchase)|pay now|confirm|submit|buy now|sign ?in|log ?in|create account|register|subscribe|pay \$")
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
                "input[name=checkout]", "button:text-matches('check ?out|proceed', 'i')", "a:text-matches('check ?out|proceed', 'i')",
                "[aria-label*='checkout' i]", "[data-testid*=checkout i]",
                "button[class*=checkout i]", "a[class*=checkout i]",
                "form[action*=checkout] button[type=submit]"]
# WooCommerce grid quick-add / ?add-to-cart= (still label-filtered by FORBIDDEN in safe_click).
ATC_SEL = ATC_SEL + ["a[href*='add-to-cart=']", "a.ajax_add_to_cart", "button.ajax_add_to_cart",
                     "[data-action*='add-to-cart' i]", "button[class*=add_to_cart i]", "a[class*=add_to_cart i]"]
PRODUCT_HREF = re.compile(r"/products?/[^/?#]+|/shop/[^/?#]+/[^/?#]+|/shop/p/[^/?#]+|/shop/[^/?#]+/?$|/p/[^/?#]+|/item/[^/?#]+"
                          r"|/store/p/[^/?#]+|/store/[^/?#]+"
                          r"|/site/[^?#]+\.p$|/dp/[A-Z0-9]{10}|/ip/[^/?#]+/\d+|/gift-cards/[a-z0-9]+[_-][a-z0-9_-]+/?$|/pd/[^/?#]+|/sku/[^/?#]+|-p-\d+|/product-detail/"
                          r"|/product-page/[^/?#]+|/goods/[^/?#]+|/merch/[^/?#]+|/catalog/[^/?#]+/[^/?#]+|/detail/[^/?#]+"
                          r"|/[a-z]{2}(?:-[a-z]{2})?/products/[^/?#]+")
SHOP_HREF = re.compile(r"(?i)/(shop|store|products|collections/all|catalog|merch|all-products|menu|order-online|buy)/?$")
NAV_TEXT_RX = re.compile(r"(?i)^(shop( all| now)?|store|products|catalog|all products|merch|gift cards|order online)$")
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
]
DRAWER_VIEW_SEL = [
    "[class*=drawer i] a:has-text('View cart')", "[class*=drawer i] a:has-text('View Cart')",
    "[class*=drawer i] a:has-text('View bag')", "[class*=mini-cart i] a[href*='/cart']",
    "[class*=cart-drawer i] a[href*='/cart']", "[id*=cart-drawer i] a[href*='/cart']",
    "[class*=drawer i] a[href*='/bag']", "[class*=drawer i] a[href*='/basket']",
]
CART_LINK_SEL = ["a[href*='/cart']", "a[href*='/bag']", "a[href*='/basket']", "a[href*='/shopping-cart']",
                 "a[aria-label*='cart' i]", "[aria-label*='cart' i]"]
CART_PATHS = ("/cart", "/bag", "/basket")
CHECKOUT_PATHS = ("/checkout", "/checkout/", "/checkouts")

class Budget(Exception): pass

class Site:
    def __init__(self, d, ctx, rp, shots):
        self.d, self.ctx, self.rp, self.shots = d, ctx, rp, shots
        self.loads, self.last = 0, 0.0
    def allowed(self, url): return self.rp.can_fetch(crawl.UA_TOKEN, url)
    def tick(self):
        if self.loads >= MAX_LOADS: raise Budget()
        wait = SPACING - (time.time() - self.last)
        if wait > 0: time.sleep(wait)
        self.loads += 1; self.last = time.time()
    def goto(self, page, url):
        self.tick(); r = page.goto(url, timeout=NAV_TIMEOUT, wait_until="domcontentloaded")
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

ROLE_RX = {"atc": re.compile(r"(?i)^\W*(add to (cart|bag|basket|order)|add|add item|buy gift card|purchase gift card)\b|\badd to (cart|bag|basket)\b"),
           "checkout": re.compile(r"(?i)^\s*(secure )?(check ?out|begin checkout|go to checkout|continue to checkout|proceed to (checkout|payment|purchase)|checkout now)\b"),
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
                if FORBIDDEN.search(label) and kind != "guest": continue
                if kind == "guest" and re.search(r"(?i)sign ?in|log ?in|create", label) and not rx.search(label): continue
                if kind != "guest" and _locator_disabled(el): continue
                if not _href_allowed(site, page, el): continue
                if not _click_resilient(site, page, el): continue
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
                if FORBIDDEN.search(label): continue
                if not _click_resilient(site, page, el): continue
                try: page.wait_for_load_state("networkidle", timeout=10000)
                except Exception: pass
                time.sleep(1.5); return "text:atc", (label or "Add to cart")[:80]
        except Budget: raise
        except Exception: pass
    return None

def choose_variants(page):
    """Pick the first real option in required selects / first enabled swatch, so add-to-cart is enabled. No typing."""
    picked = []
    try:
        for el in page.query_selector_all("select:visible")[:4]:
            opts = el.eval_on_selector_all("option", "os => os.filter(o => o.value && !o.disabled).map(o => o.value)")
            cur = el.evaluate("e => e.value")
            if opts and (not cur or cur in ("", "0", "select")):
                el.select_option(value=opts[0]); picked.append("select")
        for grp in page.query_selector_all("[role=radiogroup]:visible, fieldset:visible")[:3]:
            if grp.query_selector("input:checked, [aria-checked=true]"): continue
            opt = grp.query_selector("input[type=radio]:not([disabled]), [role=radio]:not([aria-disabled=true])")
            if opt:
                try: opt.check(timeout=3000) if opt.evaluate("e => e.tagName") == "INPUT" else opt.click(timeout=3000); picked.append("radio")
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

EMPTY_CART = re.compile(r"(?i)(your )?(shopping )?(cart|bag|basket) is (currently )?empty|no items in (your )?(cart|bag)")
STRONG_PRODUCT = re.compile(r"/site/[^?#]+\.p$|/dp/|/ip/|/products/|/product/|/gift-cards/[a-z0-9]+[_-]")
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
PRICE_LINKS_JS = """() => {
  const host = location.host, out = [];
  const cur = /(?:[$€£]\\s?\\d|\\b(?:USD|EUR|GBP|CAD|AUD|BTC|sats)\\b)/i;
  const cardSel = 'article, [class*=product i], [data-product-id]';
  for (const a of document.querySelectorAll('a[href]')) {
    let u; try { u = new URL(a.href); } catch (e) { continue; }
    if (u.host !== host || u.pathname.length < 4 || /\\/(cart|checkout|account|login|signin|help|search)/i.test(u.pathname)) continue;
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
  return [...new Set(out)].slice(0, 20);
}"""
CATEGORY_HREF = re.compile(r"(?i)/(c|category|categories|collections|shop|browse|store|deals|gift-cards?|best-?sellers?|product-category|catalog|merch|all-products|menu|order-online|buy)(/|$)|\.c$|/cat\d")
def price_links(page):
    """Same-host links inside a card that shows a price: product tiles on home/category pages, whatever the URL shape."""
    try: return page.evaluate(PRICE_LINKS_JS)
    except Exception: return []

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
                if FORBIDDEN.search(label): continue
                if not _click_resilient(site, page, el): continue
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

def load_local_cfg(path=LOCAL_CFG):
    """{"name","email_fmt","address":{line1,line2,city,state,zip,country}} or {} if absent."""
    if not os.path.exists(path): return {}
    with open(path) as f: return json.load(f)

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
                    try: el.select_option(label=val)
                    except Exception: el.select_option(value=val)
                else: el.fill(val)
                done.append({"field": key, "kind": kind, "value": "<address>" if kind.startswith("addr:") else val})
            except Exception: pass
            break
    return done

def shopify_cheapest(site, base):
    url = base + "/products.json?limit=250"
    if not site.allowed(url): return None
    site.tick()
    try:
        r = site.ctx.request.get(url, timeout=20000)
        if not r.ok: return None
        best = None
        for p in r.json().get("products", []):
            for v in p.get("variants", []):
                price = float(v.get("price") or 0)
                if v.get("available") and price > 0 and (best is None or price < best[0]):
                    best = (price, f"{base}/products/{p['handle']}?variant={v['id']}")
        return best[1] if best else None
    except Exception: return None

PAY_CONTAINER_SEL = ("#payment, .wc_payment_methods, [class*=payment-method i], [id*=payment-method i], [data-testid*=payment i], "
                     "fieldset:has(legend:text-matches('payment', 'i')), section:has(h2:text-matches('payment', 'i'))")
def payment_text(page):
    """Visible text of payment-option containers only (so product titles never count as evidence); '' if none."""
    try:
        return "\n".join(t for t in page.eval_on_selector_all(PAY_CONTAINER_SEL, "els => els.filter(e => e.offsetParent).map(e => e.innerText)") if t)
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
def same_site(url, base):
    return bool(site_host(url)) and site_host(url) == site_host(base)
def nav_text_is_shop(text):
    return bool(NAV_TEXT_RX.match(re.sub(r"\s+", " ", (text or "").strip())))
def collection_links(pairs, base):
    """Same-host shop/category/nav links, shop indexes first. Used for up to 2 collection hops."""
    scored = []
    for href, text in pairs or []:
        if not href or not same_site(href, base): continue
        path = urlparse(href).path or "/"
        if EXCLUDE_LEAF.search(path): continue
        if SHOP_HREF.search(path): score = 0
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
        if EXCLUDE_LEAF.search(path): continue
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
        if EXCLUDE_LEAF.search(path): continue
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
    if re.search(r"(?i)disabled|sold-?out|out-of-stock", blob): return True
    if FORBIDDEN.search(attrs.get("text") or ""): return True
    return False
def swatch_skip(attrs):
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
def drawer_action(site, page):
    """After add-to-cart, prefer a visible drawer checkout or view-cart link over a blind /cart navigation."""
    hit = safe_click(site, page, DRAWER_CHECKOUT_SEL)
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
                    if not same_site(absu, page.url) or not site.allowed(absu): continue
                    return ("view_cart", absu, label[:80])
                except Exception: continue
    except Exception: return None
    return None
def visible_cart_url(site, page):
    """Header/drawer cart link, robots-checked, before guessing /cart /bag /basket."""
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
                    if not re.search(r"(?i)/(cart|bag|basket|shopping-cart)(/|$)", urlparse(absu).path or ""): continue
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
def open_allowed_cart(site, page, base, res):
    """After add-to-cart: drawer, then an allowed header cart link, then /cart /bag /basket.
    site.allowed(url) is checked for that candidate immediately before navigation. A disallowed
    /checkout or /checkouts/ never aborts an allowed drawer, header link, /cart, /bag, or /basket.
    Returns 'checkout', 'cart', 'disallowed', or None (every cart URL disallowed)."""
    try: page.wait_for_load_state("networkidle", timeout=1500)
    except Exception: pass
    drawer = drawer_action(site, page)
    if drawer and drawer[0] == "checkout":
        if not site.allowed(page.url):
            res.update(step_reached="checkout_disallowed", n=f"checkout URL disallowed by robots: {page.url}; not read")
            return "disallowed"
        res["path"].append(["drawer_checkout", drawer[1], drawer[2], page.url])
        return "checkout"
    if drawer and drawer[0] == "view_cart" and site.allowed(drawer[1]):
        st = site.goto(page, drawer[1]); res["path"].append(["drawer_cart", page.url, st])
    elif not re.search(r"(?i)/(cart|basket|bag|shopping-cart)(/|$|\?)", page.url or ""):
        cart = visible_cart_url(site, page)
        if cart and not site.allowed(cart):
            cart = None
        if not cart:
            for p in CART_PATHS:
                url = base + p
                if site.allowed(url):
                    cart = url
                    break
        if not cart or not site.allowed(cart):
            res.update(n="robots disallows cart paths; stopped", shot=site.shot(page, "cart")); res["robots_stop"] = "/cart"
            return None
        st = site.goto(page, cart); res["path"].append(["cart", page.url, st])
    return "cart"
def direct_checkout_fallback(site, page, base, res):
    """Try /checkout, /checkout/, /checkouts. Skip a robots-disallowed URL. An allowed 4xx/5xx or
    non-checkout miss does not stop the search. Returns ('direct', path) or None. Never fetches a disallowed URL."""
    for p in CHECKOUT_PATHS:
        url = base + p
        if not site.allowed(url):
            continue
        st = site.goto(page, url); res["path"].append(["checkout_direct", page.url, st])
        if not site.allowed(page.url):
            continue
        try: title = page.title()
        except Exception: title = ""
        if looks_like_checkout(st, page.url, title):
            return ("direct", p)
    return None

def visible_fields(page):
    return page.eval_on_selector_all("input:visible,select:visible,textarea:visible",
        "els => els.filter(e => !['hidden','submit','button','checkbox','radio'].includes(e.type)).map(e => [e.name,e.id,e.autocomplete,e.placeholder,e.getAttribute('aria-label')].filter(Boolean).join(' '))")

def probe(browser, d, tos, out_dir):
    res = {"d": d, "ts": crawl.now(), "ua": crawl.UA, "vantage": crawl.VANTAGE, "step_reached": None, "pm_visible": None,
           "methods": [], "processors": [], "btc_offered": "unknown", "privacy": [], "shot": None, "loads": 0, "n": None, "path": []}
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
        if not site.allowed(base + "/"):
            res.update(step_reached="skipped", n="robots disallows /"); return res
        page = ctx.new_page()
        try:
            st = site.goto(page, base + "/"); res["path"].append(["home", page.url, st])
            wall = crawl.detect_wall(page, st, page.title(), page.content())
            if wall: res.update(step_reached="home_blocked", n=f"wall {wall}", shot=site.shot(page, "blocked")); return res
            res["step_reached"] = "home"
            base = f"{urlparse(page.url).scheme}://{urlparse(page.url).netloc}"
            try: home_html = page.content()
            except Exception: home_html = ""
            note_ship(res, home_html, page.url, home=True)
            hop_urls = [page.url]
            purl = shopify_cheapest(site, base)
            hrefs = page.eval_on_selector_all("a[href]", "els => els.map(e => e.href)")
            try: nav_pairs = page.eval_on_selector_all("a[href]", "els => els.map(e => [e.href, ((e.innerText||'')+' '+(e.getAttribute('aria-label')||'')).replace(/\\s+/g,' ').trim()])")
            except Exception: nav_pairs = [(h, "") for h in hrefs]
            if not purl:
                purl = (rank_products([h for h in hrefs if same_site(h, base) and PRODUCT_HREF.search(urlparse(h).path) and site.allowed(h)]) or [None])[0]
            if not purl:
                jld = [u for u in jsonld_product_urls(home_html, base) if site.allowed(u)]
                if jld:
                    purl = rank_products(jld)[0]; res["path"].append(["jsonld", purl])
            if not purl:
                sm = sitemap_products(site, base); res["sitemap_products"] = len(sm)
                purl = sm[0] if sm else None
                if purl: res["path"].append(["sitemap", purl])
            if not purl:   # product tiles with a visible price (currency symbol or code)
                pl = [h for h in price_links(page) if site.allowed(h)]
                if pl: purl = pl[0]; res["path"].append(["price_tile", purl])
            if not purl:   # up to 2 collection/shop hops: home -> shop -> category -> product
                seen_hops = set(hop_urls)
                for _hop in range(2):
                    cols = [u for u in collection_links(nav_pairs, page.url) if u not in seen_hops and site.allowed(u)]
                    if not cols: break
                    cat = cols[0]; seen_hops.add(cat)
                    st = site.goto(page, cat); res["path"].append(["collection", page.url, st]); hop_urls.append(page.url)
                    if crawl.detect_wall(page, st, page.title(), page.content()): break
                    try: hop_html = page.content()
                    except Exception: hop_html = ""
                    hrefs = page.eval_on_selector_all("a[href]", "els => els.map(e => e.href)")
                    try: nav_pairs = page.eval_on_selector_all("a[href]", "els => els.map(e => [e.href, ((e.innerText||'')+' '+(e.getAttribute('aria-label')||'')).replace(/\\s+/g,' ').trim()])")
                    except Exception: nav_pairs = [(h, "") for h in hrefs]
                    jld = [u for u in jsonld_product_urls(hop_html, page.url) if site.allowed(u)]
                    pl = ([h for h in price_links(page) if site.allowed(h)]
                          or rank_products(jld)
                          or rank_products([h for h in hrefs if same_site(h, page.url) and PRODUCT_HREF.search(urlparse(h).path) and site.allowed(h)]))
                    if pl:
                        purl = pl[0]; break
                    base = f"{urlparse(page.url).scheme}://{urlparse(page.url).netloc}"
            c = None
            if not purl:
                c = _quick_add(site, page, hop_urls)
                if not c:
                    res.update(n="no product link found", shot=site.shot(page, "home")); return res
            else:
                cands = [purl] + rank_products([h for h in hrefs if same_site(h, purl) and h != purl and PRODUCT_HREF.search(urlparse(h).path) and site.allowed(h)])
                for purl in cands[:3]:
                    if not site.allowed(purl): res["n"] = "product page disallowed by robots"; continue
                    st = site.goto(page, purl); res["path"].append(["product", page.url, st]); res["step_reached"] = "product"
                    if crawl.detect_wall(page, st, page.title(), page.content()) or (st and st in (401, 403, 429)):
                        res.update(step_reached="product_blocked", n=f"product page HTTP {st}", shot=site.shot(page, "blocked")); return res
                    try: note_ship(res, page.content(), page.url, home=False)
                    except Exception: pass
                    res["variants"] = choose_variants(page)
                    c = safe_click(site, page, ATC_SEL) or role_click(site, page, "atc")
                    if c: break
                if not c:
                    c = _quick_add(site, page, hop_urls)
                if not c:
                    res.update(n="no add-to-cart button (or out of stock)", shot=site.shot(page, "product")); return res
            res["path"].append(["add_to_cart", c[0], c[1]]); res["step_reached"] = "added_to_cart"
            opened = open_allowed_cart(site, page, base, res)
            if opened == "disallowed" or not opened:
                return res
            if opened != "checkout":
                try: body = page.inner_text("body")
                except Exception: body = ""
                if EMPTY_CART.search(body):
                    res.update(n="add-to-cart click did not register (cart empty)", shot=site.shot(page, "cart")); return res
                res["step_reached"] = "cart"
                try: res["landed_cart"] = landed_cost(page.inner_text("body"))
                except Exception: pass
                c = safe_click(site, page, CHECKOUT_SEL) or role_click(site, page, "checkout")
                if not c and re.search(r"(?i)/(cart|basket|bag)", page.url) and site.allowed(base + "/cart"):
                    st = site.goto(page, base + "/cart"); res["path"].append(["cart_reload", page.url, st])
                    c = safe_click(site, page, CHECKOUT_SEL) or role_click(site, page, "checkout")
                if not c:   # /checkout, /checkout/, /checkouts when robots allows; skip allowed misses
                    c = direct_checkout_fallback(site, page, base, res)
                if not c: res.update(n="no checkout button", shot=site.shot(page, "cart")); return res
                res["path"].append(["checkout_click", c[0], c[1], page.url])
                if not site.allowed(page.url):
                    res.update(step_reached="checkout_disallowed", n=f"checkout URL disallowed by robots: {page.url}; not read"); return res
            res["step_reached"] = "checkout"
            text = page.inner_text("body"); html = page.content()
            frames = [f.url for f in page.frames]
            hosts = [urlparse(u).netloc for u in frames + page.eval_on_selector_all("script[src],a[href],form[action]", "els => els.map(e => e.src || e.href || e.action)")]
            fields = visible_fields(page)
            if GUEST_TEXT.search(text):
                res["guest_seen"] = GUEST_TEXT.search(text).group(0)
                g = role_click(site, page, "guest")
                if g:
                    res["path"].append(["guest_click", g[0], g[1], urlparse(page.url).path])
                    if not site.allowed(page.url):
                        res.update(step_reached="checkout_disallowed", n=f"guest URL disallowed: {urlparse(page.url).path}"); return res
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
            pay_codes = {m["c"] for m in res["methods"]}
            if res["methods"] and (not fields or (PAY_SCREEN_RX.search(text) and len(pay_codes) >= 2)):
                res.update(step_reached="payment_methods", pm_visible="yes")
            else:
                gate = classify_gate(fields)
                cfg = load_local_cfg()
                for _ in range(2):   # contact step, then (if configured) address step
                    if gate not in ("after_contact_form", "after_address"): break
                    if phone_required(page): gate = "after_phone"; break
                    plan = contact_plan(fields, d, cfg)
                    if not plan: break
                    filled = fill_contact(page, plan); res.setdefault("contact_filled", []).extend(filled)
                    c = safe_click(site, page, CONTINUE_SEL) if filled else None
                    if not c: break
                    res["path"].append(["continue", c[0], c[1], urlparse(page.url).path])
                    if not site.allowed(page.url):
                        res.update(step_reached="checkout_disallowed", n=f"post-contact URL disallowed: {urlparse(page.url).path}"); return res
                    res["step_reached"] = "after_address" if any(x["kind"].startswith("addr:") for x in filled) else "after_contact"
                    text = page.inner_text("body"); html = page.content(); frames = [f.url for f in page.frames]
                    fields = visible_fields(page); gate = classify_gate(fields)
                    ptext = payment_text(page)
                    res["methods"] = find_methods(ptext or text)
                    res["processors"] = find_processors(html + " " + " ".join(frames), d, hosts)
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
