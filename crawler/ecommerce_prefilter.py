#!/usr/bin/env python3
"""HTTP-only online-store pre-filter for FloppyKitMapBot.

One polite homepage fetch per domain (honest UA, robots.txt, stored terms,
SSRF egress guard, >=2s between hosts). No login, no stealth, no CAPTCHA
bypass, and no browser automation. Classifies a candidate before a heavier
checkout probe.

CLI: python3 crawler/ecommerce_prefilter.py --candidates <file> --out <jsonl>
"""
from __future__ import annotations

import argparse
import ast
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import egress
import gate
from ua import UA

PACE_FLOOR = 2.0
FETCH_TIMEOUT = 20
MAX_BYTES = 1_000_000

WALKIN_SHOPS = frozenset({
    "hairdresser", "barber", "beauty", "massage", "tattoo", "nails", "spa",
    "car_repair", "dentist", "clinic", "pet_grooming", "laundry", "dry_cleaning",
    "locksmith", "optician", "tailor", "chiropractor", "acupuncture",
})

# Any one of these markers is a strong platform signal.
PLATFORM_MARKERS = (
    ("shopify", ("cdn.shopify.com", "shopify.shop", "/cart.js")),
    ("woocommerce", ("wp-content/plugins/woocommerce", "wc-ajax", "woocommerce-cart")),
    ("bigcommerce", ("cdn11.bigcommerce.com", "bc-sf-filter")),
    ("magento", ("magento_checkout", "/checkout/cart")),
    ("prestashop", ("prestashop", "id_product")),
    ("wix", ("wix-stores", "wixstores")),
    ("ecwid", ("app.ecwid.com",)),
    ("snipcart", ("cdn.snipcart.com",)),
)

# (?<!/) so a host like https://shop.example/ is not a /shop path.
STOREFRONT = (
    ("/cart", re.compile(r"(?<!/)/cart(?![a-z0-9_])")),
    ("/checkout", re.compile(r"(?<!/)/checkout(?![a-z0-9_])")),
    ("/shop", re.compile(r"(?<!/)/shop(?![a-z0-9_])")),
    ("/products", re.compile(r"(?<!/)/products(?![a-z0-9_])")),
    ("/product/", re.compile(r"(?<!/)/product/")),
    ("add to cart", re.compile(r"add to cart")),
    ("add to bag", re.compile(r"add to bag")),
    ("shopping cart", re.compile(r"shopping cart")),
    ("view cart", re.compile(r"view cart")),
    ("buy now", re.compile(r"buy now")),
)

BOOKING = (
    ("/book/", re.compile(r"(?<!/)/book(?:/|\?|#|$)")),
    ("/appointments", re.compile(r"(?<!/)/appointments(?![a-z0-9_])")),
    ("square.site/book/", re.compile(r"square\.site/book/")),
    ("book now", re.compile(r"book now")),
    ("book an appointment", re.compile(r"book an appointment")),
    ("walk-ins welcome", re.compile(r"walk-ins welcome")),
)

HOURS_MENU = (
    ("opening hours", re.compile(r"opening hours")),
    ("visit us", re.compile(r"visit us")),
    ("our menu", re.compile(r"our menu")),
)

# Cart/product presence blocks the hours/menu brochure rule only.
CART_PRODUCT = re.compile(
    r"(?<!/)/cart(?![a-z0-9_])|(?<!/)/checkout(?![a-z0-9_])|(?<!/)/products?(?:/|(?![a-z0-9_]))"
    r"|\bshopping cart\b|\bview cart\b|\badd to cart\b|\badd to bag\b|\bbuy now\b"
    r"|\bcart\b|\bproducts?\b"
)

SCHEMA_TYPES = ("Product", "Offer", "ItemList", "OnlineStore")
_LDJSON = re.compile(
    r"(?is)<script\b[^>]*\btype\s*=\s*['\"]application/ld\+json['\"][^>]*>(.*?)</script>"
)
_SQUARE_STORE = re.compile(
    r"(?<!/)/cart(?![a-z0-9_])|(?<!/)/item(?![a-z0-9_])|(?<!/)/items(?![a-z0-9_])|(?<!/)/store(?![a-z0-9_])"
    r"|\bproduct\b|\badd to cart\b|\bshopping cart\b|\bbuy now\b"
)


def crawl_pace():
    """crawl.PACE without importing crawl (that module starts browser automation)."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "crawl.py")
    tree = ast.parse(open(path, encoding="utf-8").read())
    for node in tree.body:
        if not isinstance(node, ast.Assign):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == "PACE" and isinstance(node.value, ast.Constant):
                return float(node.value.value)
    return PACE_FLOOR


def effective_pace(pace):
    """Default max(2.0, crawl.PACE). Caller values are floored at 2.0."""
    if pace is None:
        pace = crawl_pace()
    return max(PACE_FLOOR, float(pace))


def norm_domain(value):
    raw = (value or "").strip()
    if not raw or raw.startswith("#"):
        return ""
    if "://" in raw or raw.startswith("//"):
        host = urllib.parse.urlsplit(raw if "://" in raw else "https:" + raw).hostname or ""
        return gate._norm_domain(host)
    raw = raw.split("/")[0].strip()
    if raw.count(":") == 1 and not raw.startswith("["):
        raw = raw.split(":", 1)[0]
    return gate._norm_domain(raw)


def norm_osm(value):
    if value is None:
        return None
    s = str(value).strip().lower().replace("-", "_").replace(" ", "_")
    if s.startswith("shop="):
        s = s[5:]
    return s or None


def _host(url):
    return gate._norm_domain(urllib.parse.urlsplit(url or "").hostname or "")


def _combine(html, url, headers):
    parts = [html or "", url or ""]
    if headers:
        for key, val in headers.items():
            parts.append(f"{key}: {val}")
    text = "\n".join(parts)
    text = text.replace("\xa0", " ").replace("&nbsp;", " ")
    return re.sub(r"[ \t]+", " ", text)


def _collect_types(node, out):
    if isinstance(node, dict):
        kind = node.get("@type")
        if isinstance(kind, str):
            out.append(kind)
        elif isinstance(kind, list):
            out.extend(str(x) for x in kind if x is not None)
        for val in node.values():
            _collect_types(val, out)
    elif isinstance(node, list):
        for item in node:
            _collect_types(item, out)


def jsonld_signals(html):
    hits = []
    for match in _LDJSON.finditer(html or ""):
        body = match.group(1).strip()
        types = []
        try:
            _collect_types(json.loads(body), types)
        except Exception:
            types = re.findall(r"""["']@type["']\s*:\s*["']([^"']+)["']""", body)
        for kind in types:
            for want in SCHEMA_TYPES:
                label = f"jsonld:{want}"
                if want in str(kind) and label not in hits:
                    hits.append(label)
    return hits


def _square_signals(low, url):
    host = _host(url)
    on_host = host == "square.site" or host.endswith(".square.site")
    booking = any(rx.search(low) for _label, rx in BOOKING) or "/book/" in (urllib.parse.urlsplit(url or "").path or "")
    storeish = bool(_SQUARE_STORE.search(low))
    signals = []
    if on_host and not (booking and not storeish):
        signals.append(".square.site")
    assets = [token for token in ("cdn.editmysite.com", "squareup.com/online-store", "square-online") if token in low]
    if assets and storeish:
        signals.extend(assets)
    return signals


def _squarespace_signals(low):
    signals = []
    if "sqs-add-to-cart-button" in low:
        signals.append("sqs-add-to-cart-button")
    if "sqspcdn" in low and re.search(r"(?<!/)/cart(?![a-z0-9_])", low):
        signals.append("sqspcdn+/cart")
    return signals


def _btcpay_signals(low):
    if "btcpay" in low and re.search(r"store|checkout|\bpay\b|/pay(?![a-z0-9_])", low):
        return ["btcpay+store/checkout/pay"]
    return []


def _storefront_hits(low):
    return [label for label, rx in STOREFRONT if rx.search(low)]


def classify_homepage(html, url="", headers=None, osm_shop=None):
    """Pure homepage classification. No network.

    Returns kind online-store, in-person-brochure, or unclear.
    """
    html = html or ""
    url = url or ""
    low = _combine(html, url, headers).lower()
    signals = []
    platform = None

    for name, markers in PLATFORM_MARKERS:
        hit = [marker for marker in markers if marker.lower() in low]
        if not hit:
            continue
        if platform is None:
            platform = name
        signals.extend(f"platform:{name}:{marker}" for marker in hit)

    for name, extra in (
        ("square", _square_signals(low, url)),
        ("squarespace", _squarespace_signals(low)),
        ("btcpay", _btcpay_signals(low)),
    ):
        if not extra:
            continue
        if platform is None:
            platform = name
        signals.extend(f"platform:{name}:{marker}" for marker in extra)

    schema = jsonld_signals(html)
    signals.extend(schema)
    storefront = _storefront_hits(low)
    signals.extend(f"storefront:{marker}" for marker in storefront)

    if platform or schema or len(storefront) >= 2:
        if platform:
            reason = f"{platform} storefront signal"
        elif schema:
            reason = "JSON-LD @type contains " + ", ".join(item.split(":", 1)[1] for item in schema)
        else:
            reason = f"{len(storefront)} storefront markers: " + ", ".join(storefront)
        return {"kind": "online-store", "platform": platform, "signals": signals, "reason": reason}

    osm = norm_osm(osm_shop)
    brochure = []
    if osm in WALKIN_SHOPS:
        brochure.append(f"osm_shop:{osm}")
    booking = [label for label, rx in BOOKING if rx.search(low)]
    brochure.extend(f"brochure:{label}" for label in booking)
    hours = []
    if not CART_PRODUCT.search(low):
        hours = [label for label, rx in HOURS_MENU if rx.search(low)]
        brochure.extend(f"brochure:{label}" for label in hours)
    if brochure:
        if osm in WALKIN_SHOPS:
            reason = f"walk-in osm_shop {osm}"
        elif booking:
            reason = "booking/walk-in marker " + booking[0]
        else:
            reason = "in-person marker " + ", ".join(hours)
        return {"kind": "in-person-brochure", "platform": None, "signals": signals + brochure, "reason": reason}

    return {
        "kind": "unclear",
        "platform": None,
        "signals": signals,
        "reason": "no strong online-store or walk-in signal",
    }


def homepage_url(domain):
    host = domain.encode("idna").decode("ascii")
    return f"https://{host}/"


def fetch_homepage(url, timeout=FETCH_TIMEOUT):
    """One gated homepage GET. Raises gate.GateRefused; other failures return error."""
    try:
        egress.egress_check(url)
    except egress.EgressRefused as exc:
        raise gate.GateRefused(gate.redact(str(exc))) from exc
    gate.check(url)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(MAX_BYTES)
            headers = {k.lower(): v for k, v in resp.headers.items()}
            return {
                "html": raw.decode("utf-8", "replace"),
                "url": resp.geturl(),
                "headers": headers,
                "http": getattr(resp, "status", None),
                "error": None,
            }
    except gate.GateRefused:
        raise
    except urllib.error.HTTPError as exc:
        return {"html": "", "url": url, "headers": {}, "http": exc.code, "error": f"HTTP {exc.code}"}
    except Exception as exc:
        return {"html": "", "url": url, "headers": {}, "http": None, "error": f"{type(exc).__name__}: {exc}"}


def load_candidates(path):
    text = open(path, encoding="utf-8").read()
    if path.lower().endswith(".json"):
        data = json.loads(text)
        if isinstance(data, dict):
            data = data.get("candidates") or data.get("sites") or data.get("domains") or []
        rows = []
        for item in data:
            if isinstance(item, str):
                domain = norm_domain(item)
                osm = None
            elif isinstance(item, dict):
                domain = norm_domain(item.get("d") or item.get("host") or item.get("website") or item.get("domain") or "")
                osm = item.get("osm_shop")
                if osm is None:
                    osm = item.get("osm:shop")
            else:
                continue
            if domain:
                rows.append({"d": domain, "osm_shop": norm_osm(osm)})
        return rows
    rows = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        stripped = re.sub(r"\s+#.*$", "", stripped).strip()
        domain = norm_domain(stripped)
        if domain:
            rows.append({"d": domain, "osm_shop": None})
    return rows


def load_blocked(path):
    """Stored refusals. A later non-refusal never clears an earlier refusal."""
    blocked = {}
    if not path:
        return blocked
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            domain = norm_domain(rec.get("d") or rec.get("domain") or rec.get("host") or "")
            if not domain:
                continue
            status, tos = rec.get("status"), rec.get("tos")
            if gate._is_refusal(status, tos):
                blocked[domain] = {"status": status, "tos": tos}
    return blocked


def _ts():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _row(domain, kind, platform, signals, reason, http, ts=None):
    return {
        "d": domain,
        "kind": kind,
        "platform": platform,
        "signals": signals,
        "reason": reason,
        "http": http,
        "ts": ts or _ts(),
    }


def _blocked_row(domain, status, tos, ts=None):
    return _row(
        domain, "blocked", None, [f"stored:{status}"],
        f"stored verdict status={status} tos={tos}", None, ts,
    )


def prefilter(candidates, blocked=None, pace=None, fetch=None, sleep=None, now=None):
    """Classify candidates. Blocked stored verdicts are not fetched."""
    blocked = blocked or {}
    pace = effective_pace(pace)
    fetch = fetch or fetch_homepage
    sleep = sleep or time.sleep
    now = now or time.monotonic
    rows = []
    seen = set()
    last = None
    for cand in candidates:
        domain = norm_domain(cand.get("d") or "")
        if not domain or domain in seen:
            continue
        seen.add(domain)
        ts = _ts()
        stored = blocked.get(domain)
        if stored:
            rows.append(_blocked_row(domain, stored.get("status"), stored.get("tos"), ts))
            continue
        if not re.fullmatch(r"[a-z0-9.-]+", domain) or "." not in domain:
            rows.append(_row(domain, "error", None, [], "invalid domain", None, ts))
            continue
        url = homepage_url(domain)
        if last is not None:
            delay = pace - (now() - last)
            if delay > 0:
                sleep(delay)
        try:
            fetched = fetch(url)
        except gate.GateRefused as exc:
            last = now()
            rows.append(_row(domain, "blocked", None, ["gate"], gate.redact(str(exc))[:300], None, ts))
            continue
        except Exception as exc:
            last = now()
            rows.append(_row(domain, "error", None, [], f"{type(exc).__name__}: {exc}"[:300], None, ts))
            continue
        last = now()
        if fetched.get("error"):
            rows.append(_row(domain, "error", None, [], str(fetched["error"])[:300], fetched.get("http"), ts))
            continue
        classified = classify_homepage(
            fetched.get("html") or "",
            url=fetched.get("url") or url,
            headers=fetched.get("headers") or None,
            osm_shop=cand.get("osm_shop"),
        )
        rows.append(_row(
            domain, classified["kind"], classified["platform"], classified["signals"],
            classified["reason"], fetched.get("http"), ts,
        ))
    return rows


def _write_lines(path, domains):
    if not path:
        return
    os.makedirs(os.path.dirname(os.path.abspath(path)) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        for domain in domains:
            fh.write(domain + "\n")


def write_outputs(rows, out_path, online_out=None, brochure_out=None):
    os.makedirs(os.path.dirname(os.path.abspath(out_path)) or ".", exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, separators=(",", ":")) + "\n")
    _write_lines(online_out, [row["d"] for row in rows if row["kind"] == "online-store"])
    _write_lines(brochure_out, [row["d"] for row in rows if row["kind"] == "in-person-brochure"])


def main(argv=None):
    ap = argparse.ArgumentParser(description="HTTP-only online-store pre-filter (FloppyKitMapBot)")
    ap.add_argument("--candidates", required=True, help="domain list (.txt or .json)")
    ap.add_argument("--records", default=None, help="records ndjson; stored refusals are not fetched")
    ap.add_argument("--out", required=True, help="jsonl classification output")
    ap.add_argument("--online-out", default=None, help="online-store domains, one per line")
    ap.add_argument("--brochure-out", default=None, help="in-person-brochure domains, one per line")
    ap.add_argument("--pace", type=float, default=None, help="seconds between hosts (floor 2.0, default max(2.0, crawl.PACE))")
    args = ap.parse_args(argv)
    try:
        candidates = load_candidates(args.candidates)
        blocked = load_blocked(args.records)
    except (OSError, json.JSONDecodeError) as exc:
        print(f"ecommerce_prefilter: {exc}", file=sys.stderr)
        return 2
    rows = prefilter(candidates, blocked=blocked, pace=args.pace)
    write_outputs(rows, args.out, args.online_out, args.brochure_out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
