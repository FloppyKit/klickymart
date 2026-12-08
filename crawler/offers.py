"""GO D1: product offers, deterministic only. Order per site (robots first, <=10 requests/site, >=2 s apart):
Shopify /products.json -> sitemap product URLs + schema.org Product/Offer JSON-LD. UCP Storefront Catalog is NOT stored:
Shopify's catalog usage guidelines forbid caching results, so UCP is used live only (Worker /offers). Never adds to cart."""
import copy, json, os, re, sys, time, html, hashlib, datetime, gzip, tempfile, threading, urllib.request, urllib.error, urllib.robotparser, concurrent.futures as cf
from urllib.parse import urljoin, urlparse
from ua import UA, UA_TOKEN

MAX_REQ = 10
PACE_SECONDS = 2
STOCK = {"instock": "in", "outofstock": "out", "preorder": "preorder", "backorder": "backorder", "soldout": "out", "limitedavailability": "in", "instoreonly": "out", "onlineonly": "in"}
COND = {"newcondition": "new", "usedcondition": "used", "refurbishedcondition": "refurb", "damagedcondition": "used"}
_VOLATILE_OFFER_KEYS = frozenset({"checked_at", "t", "match_conf"})
_STATE_LOCK = threading.Lock()


def iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_state(path):
    """Load URL-keyed validator/fingerprint state JSON. Missing file returns {}."""
    if not path or not os.path.exists(path):
        return {}
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    return data if isinstance(data, dict) else {}


def save_state(path, state):
    """Atomically write URL-keyed validator/fingerprint state JSON."""
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".offers-state-", suffix=".tmp", dir=parent or ".")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2, sort_keys=True)
            f.write("\n")
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
        raise


def _header_ci(headers, name):
    if not headers:
        return None
    target = name.lower()
    if hasattr(headers, "items"):
        for k, v in headers.items():
            if str(k).lower() == target and v is not None and str(v).strip():
                return str(v).strip()
    return None


def offers_fingerprint(offers):
    """Deterministic SHA-256 hex digest of normalized offers payload (ignores volatile timestamps)."""
    normalized = []
    for o in offers or []:
        if not isinstance(o, dict):
            continue
        cleaned = {k: v for k, v in o.items() if k not in _VOLATILE_OFFER_KEYS}
        normalized.append(json.dumps(cleaned, sort_keys=True, separators=(",", ":"), ensure_ascii=True))
    normalized.sort()
    payload = "[" + ",".join(normalized) + "]"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def reconcile_offers_state(url, status, new_offers, resp_headers, state, now=None):
    """Update URL-keyed validator/fingerprint state and return reconciled offers + status.

    Rules:
    - HTTP 304 Not Modified with prior stored offers: preserve prior offers and their original price
      timestamp `t`, record status "unchanged-304", update `last_checked`, increment `unchanged_streak`.
    - HTTP 200: capture `ETag` and `Last-Modified`, compute `offers_fingerprint(new_offers)`. If it
      matches stored `offers_hash` (with prior stored offers), preserve prior offers and their original
      price timestamp `t`, record status "unchanged-hash", increment `unchanged_streak`. Otherwise
      stamp `t = now` on the new offers, reset `unchanged_streak = 0`, and record "changed" or "new".
    - Never treats missing validators/headers as unchanged.
    """
    ts = now or iso()
    etag = _header_ci(resp_headers, "ETag")
    last_modified = _header_ci(resp_headers, "Last-Modified")

    with _STATE_LOCK:
        prev = state.get(url) if isinstance(state, dict) else None
        prev = prev if isinstance(prev, dict) else None

        if status == 304:
            has_validator = bool(prev and (prev.get("etag") or prev.get("last_modified")))
            if prev and isinstance(prev.get("offers"), list) and has_validator:
                prior_offers = copy.deepcopy(prev["offers"])
                entry = {
                    "etag": etag or prev.get("etag"),
                    "last_modified": last_modified or prev.get("last_modified"),
                    "offers_hash": prev.get("offers_hash"),
                    "offers": prior_offers,
                    "last_checked": ts,
                    "last_changed": prev.get("last_changed"),
                    "unchanged_streak": int(prev.get("unchanged_streak", 0)) + 1,
                }
                if isinstance(state, dict):
                    state[url] = entry
                return {"status": "unchanged-304", "offers": copy.deepcopy(prior_offers), "entry": entry}
            reason = "304-without-validator" if (prev and isinstance(prev.get("offers"), list)) else "304-without-prior"
            return {"status": reason, "offers": [], "entry": prev}

        if status != 200:
            return {"status": f"http-{status}", "offers": [], "entry": prev}

        fresh_list = copy.deepcopy(new_offers or [])
        new_hash = offers_fingerprint(fresh_list)
        if prev and prev.get("offers_hash") == new_hash and isinstance(prev.get("offers"), list):
            prior_offers = copy.deepcopy(prev["offers"])
            entry = {
                "etag": etag,
                "last_modified": last_modified,
                "offers_hash": new_hash,
                "offers": prior_offers,
                "last_checked": ts,
                "last_changed": prev.get("last_changed"),
                "unchanged_streak": int(prev.get("unchanged_streak", 0)) + 1,
            }
            if isinstance(state, dict):
                state[url] = entry
            return {"status": "unchanged-hash", "offers": copy.deepcopy(prior_offers), "entry": entry}

        for o in fresh_list:
            if isinstance(o, dict):
                o["t"] = ts
                o["checked_at"] = ts
        entry = {
            "etag": etag,
            "last_modified": last_modified,
            "offers_hash": new_hash,
            "offers": copy.deepcopy(fresh_list),
            "last_checked": ts,
            "last_changed": ts,
            "unchanged_streak": 0,
        }
        if isinstance(state, dict):
            state[url] = entry
        return {"status": "changed" if prev else "new", "offers": fresh_list, "entry": entry}


class Site:
    def __init__(s, d, base, sleep_fn=time.sleep):
        s.d, s.base, s.n, s.log, s.rp = d, base, 0, [], None
        s._sleep = sleep_fn

    def get_conditional(s, url, state_entry=None, n=4_000_000):
        """Fetch URL respecting robots.txt, MAX_REQ, >=2s pace, honest UA, and optional HTTP validators.
        Returns (status, body_text, response_headers_dict)."""
        logged = url
        try:
            if not isinstance(url, str) or _has_control_chars(url):
                raise ValueError("invalid-url")
            url = url.strip(" ")
            parsed = urlparse(url)
            invalid = parsed.scheme not in ("http", "https") or not parsed.hostname or _has_userinfo(parsed)
        except Exception:
            invalid = True
        if invalid:
            s.log.append((logged, "invalid-url"))
            return None, "", {}
        if s.n >= MAX_REQ:
            return None, "", {}
        if s.rp is not None and not s.rp.can_fetch(UA_TOKEN, url):
            s.log.append((url, "robots-skip"))
            return "robots", "", {}
        if s.n:
            s._sleep(PACE_SECONDS)
        s.n += 1
        headers = {
            "User-Agent": UA,
            "Accept": "text/html,application/json,application/xml;q=0.9,*/*;q=0.5",
            "Accept-Language": "en-US",
        }
        if isinstance(state_entry, dict):
            if state_entry.get("etag"):
                headers["If-None-Match"] = str(state_entry["etag"])
            if state_entry.get("last_modified"):
                headers["If-Modified-Since"] = str(state_entry["last_modified"])
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=25) as r:
                b = r.read(n)
                if url.endswith(".gz") or b[:2] == b"\x1f\x8b":
                    try:
                        b = gzip.decompress(b)
                    except Exception:
                        pass
                hdrs = dict(r.headers.items()) if getattr(r, "headers", None) is not None else {}
                s.log.append((url, r.status))
                return r.status, b.decode("utf-8", "replace"), hdrs
        except urllib.error.HTTPError as e:
            hdrs = dict(e.headers.items()) if getattr(e, "headers", None) is not None else {}
            code = e.code
            try:
                e.close()
            except Exception:
                pass
            s.log.append((url, code))
            return code, "", hdrs
        except Exception as e:
            s.log.append((url, type(e).__name__))
            return None, "", {}

    def get(s, url, n=4_000_000):
        st, body, _ = s.get_conditional(url, state_entry=None, n=n)
        return st, body


def norm_stock(v):
    if not v:
        return None
    k = str(v).rsplit("/", 1)[-1].lower().replace("_", "")
    return STOCK.get(k)


def jsonld_blocks(page):
    for m in re.finditer(r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>', page, re.S | re.I):
        try:
            yield json.loads(html.unescape(m.group(1).strip()) if m.group(1).strip().startswith("&") else m.group(1).strip())
        except Exception:
            try:
                yield json.loads(re.sub(r"[\x00-\x1f]", " ", m.group(1)))
            except Exception:
                continue


def walk(o):
    if isinstance(o, list):
        for x in o:
            yield from walk(x)
    elif isinstance(o, dict):
        yield o
        for k in ("@graph", "mainEntity", "itemListElement", "item", "hasVariant"):
            if k in o:
                yield from walk(o[k])


def is_type(o, t):
    ty = o.get("@type")
    ty = ty if isinstance(ty, list) else [ty]
    return any(isinstance(x, str) and x.lower().endswith(t.lower()) for x in ty)


def offers_from_jsonld(page, url, d):
    out = []
    for blk in jsonld_blocks(page):
        for p in walk(blk):
            if not is_type(p, "Product"):
                continue
            offs = p.get("offers")
            offs = offs if isinstance(offs, list) else [offs] if offs else []
            flat = []
            for o in offs:
                if isinstance(o, dict) and is_type(o, "AggregateOffer") and o.get("offers"):
                    flat += o["offers"] if isinstance(o["offers"], list) else [o["offers"]]
                else:
                    flat.append(o)
            brand = p.get("brand")
            brand = brand.get("name") if isinstance(brand, dict) else brand
            for o in flat[:5]:
                if not isinstance(o, dict):
                    continue
                price = o.get("price") or o.get("lowPrice") or (o.get("priceSpecification") or {}).get("price") if isinstance(o.get("priceSpecification"), dict) else o.get("price") or o.get("lowPrice")
                try:
                    price = round(float(str(price).replace(",", "")), 2)
                except Exception:
                    continue
                if price <= 0:
                    continue
                seller = o.get("seller")
                seller = seller.get("name") if isinstance(seller, dict) else seller
                gtin = next((str(x) for x in (o.get("gtin13"), o.get("gtin12"), o.get("gtin14"), o.get("gtin"), p.get("gtin13"), p.get("gtin12"), p.get("gtin14"), p.get("gtin")) if x), None)
                out.append({"domain": d, "key": {"gtin": gtin, "mpn": o.get("mpn") or p.get("mpn"), "sku": o.get("sku") or p.get("sku"), "name": (p.get("name") or "")[:200], "brand": brand if isinstance(brand, str) else None},
                    "price": price, "cur": o.get("priceCurrency") or (o.get("priceSpecification") or {}).get("priceCurrency") if isinstance(o.get("priceSpecification"), dict) else o.get("priceCurrency"),
                    "stock": norm_stock(o.get("availability")), "cond": COND.get(str(o.get("itemCondition") or "").rsplit("/", 1)[-1].lower()),
                    "seller": seller if isinstance(seller, str) else None, "url": o.get("url") if isinstance(o.get("url"), str) and o["url"].startswith("http") else url,
                    "method": "jsonld", "src": url, "raw_jsonld_hash": hashlib.sha256(json.dumps(o, sort_keys=True).encode()).hexdigest()[:16]})
    return out


META = lambda page, prop: (re.search(r'<meta[^>]+(?:property|name|itemprop)=["\']' + re.escape(prop) + r'["\'][^>]*content=["\']([^"\']+)', page, re.I) or re.search(r'<meta[^>]+content=["\']([^"\']+)["\'][^>]*(?:property|name|itemprop)=["\']' + re.escape(prop) + r'["\']', page, re.I))


def offers_from_meta(page, url, d):
    """Fallback: Open Graph product price tags (og:price:amount / product:price:amount) or schema.org microdata itemprop=price."""
    for pa, pc in (("product:price:amount", "product:price:currency"), ("og:price:amount", "og:price:currency"), ("price", "priceCurrency")):
        a, c = META(page, pa), META(page, pc)
        if a and c:
            try:
                price = round(float(a.group(1).replace(",", "")), 2)
            except Exception:
                continue
            t = META(page, "og:title")
            av = META(page, "product:availability") or META(page, "og:availability") or META(page, "availability")
            return [{"domain": d, "key": {"gtin": None, "mpn": None, "sku": None, "name": html.unescape(t.group(1))[:200] if t else "", "brand": None},
                     "price": price, "cur": c.group(1).upper()[:3], "stock": norm_stock(av.group(1).replace(" ", "")) if av else None, "cond": None, "seller": None,
                     "url": url, "method": "og-meta" if pa != "price" else "microdata", "src": url}]
    return []


def offers_from_shopify(js, base, d, src):
    out = []
    for p in js.get("products", []):
        for v in p.get("variants", [])[:3]:
            try:
                price = round(float(v.get("price")), 2)
            except Exception:
                continue
            out.append({"domain": d, "key": {"gtin": v.get("barcode") or None, "mpn": None, "sku": v.get("sku") or None, "name": (p.get("title", "") + ("" if v.get("title") in (None, "Default Title") else " - " + v["title"]))[:200], "brand": p.get("vendor")},
                "price": price, "cur": None, "stock": "in" if v.get("available") else "out" if v.get("available") is False else None, "cond": None, "seller": None,
                "url": f"{base}/products/{p.get('handle')}?variant={v.get('id')}", "method": "shopify-json", "src": src, "shopify_variant": v.get("id")})
    return out


FOREIGN = re.compile(r"/(?!en-us/|en/|us/)[a-z]{2}[-_][a-z]{2}/|/(de|fr|es|it|nl|ja|jp|ko|zh|pt|no|sv|da|fi|pl|uk|gb|ca|au|en-gb|en-ca|en-au)/", re.I)
LOC_RX = re.compile(r"<loc>\s*(.*?)\s*</loc>", re.I)
PRODUCT_URL = re.compile(r"/(product|products|p|dp|item|ip|itm|shop/[^/]+)/|/p/|\.html?$|-p-\d|/pd/|/sku", re.I)
_STATIC_ASSET_EXTS = (
    ".css", ".js", ".mjs", ".cjs", ".map", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif",
    ".svg", ".ico", ".woff", ".woff2", ".ttf", ".eot", ".otf", ".pdf", ".mp4", ".webm", ".mp3",
    ".wav", ".zip", ".gz", ".webmanifest", ".json", ".xml",
)
_ANCHOR_HREF = re.compile(r'<a\b[^>]*\bhref\s*=\s*["\']([^"\'#]+)["\']', re.I)


def _same_domain(host, domain):
    h = (host or "").lower()
    base_d = (domain or "").lower()
    if h.startswith("www."):
        h = h[4:]
    if base_d.startswith("www."):
        base_d = base_d[4:]
    return bool(h and base_d and (h == base_d or h.endswith("." + base_d)))


def _is_static_asset(url):
    path = (urlparse(url).path or "").lower()
    if "/cdn/shop/" in path:
        return True
    return any(path.endswith(ext) for ext in _STATIC_ASSET_EXTS)


def _has_control_chars(text):
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in text)


def _has_userinfo(parsed):
    return parsed.username is not None or parsed.password is not None or "@" in (parsed.netloc or "")


def _normalize_site_url(raw_url, base, domain, *, allow_xml=False):
    """Resolve a same-site http(s) URL, or None if it must not be fetched.

    allow_xml=True rewrites broken single-segment sitemap typos like //sitemap.xml
    to a site-relative path before urljoin (Request would otherwise raise ValueError).
    Control characters are rejected before space trimming. Credential/userinfo URLs are never fetched.
    """
    if raw_url is None:
        return None
    raw = str(raw_url)
    if _has_control_chars(raw):
        return None
    raw = raw.strip(" ")
    if not raw:
        return None
    if allow_xml and raw.startswith("//"):
        rest = raw[2:]
        if "/" not in rest and (rest.lower().endswith(".xml") or rest.lower().endswith(".xml.gz")):
            raw = "/" + raw.lstrip("/")
    try:
        parsed_raw = urlparse(raw)
    except Exception:
        return None
    if parsed_raw.scheme and parsed_raw.scheme.lower() not in ("http", "https"):
        return None
    if _has_userinfo(parsed_raw):
        return None
    try:
        resolved = urljoin((base or "") + "/", raw)
        parsed = urlparse(resolved)
    except Exception:
        return None
    if parsed.scheme not in ("http", "https") or not _same_domain(parsed.hostname, domain) or _has_userinfo(parsed):
        return None
    if not allow_xml and _is_static_asset(resolved):
        return None
    return resolved


def _locs(xml_text, base, domain, *, allow_xml):
    out = []
    seen = set()
    for raw in LOC_RX.findall(xml_text or ""):
        raw = html.unescape(raw).strip()
        if not raw or FOREIGN.search(raw):
            continue
        nu = _normalize_site_url(raw, base, domain, allow_xml=allow_xml)
        if not nu or nu in seen or FOREIGN.search(nu):
            continue
        seen.add(nu)
        out.append(nu)
    return out


def crawl(rec, state=None, sleep_fn=time.sleep, now_fn=iso):
    d = rec["d"]
    base = rec.get("base") or ("https://" + ("" if d.count(".") > 1 else "www.") + d)
    s = Site(d, base, sleep_fn=sleep_fn)
    res = {"domain": d, "offers": [], "why": None, "checked_at": now_fn()}
    if state is not None:
        res["conditional_status"] = {}
    st, txt = s.get(base + "/robots.txt")
    if st is None or st in (401, 403, 429) or (isinstance(st, int) and st >= 500):
        res["why"] = f"robots-{st}"
        res["log"] = s.log
        return res
    rp = urllib.robotparser.RobotFileParser()
    rp.parse(txt.splitlines() if st == 200 else [])
    s.rp = rp
    if not rp.can_fetch(UA_TOKEN, base + "/"):
        res["why"] = "robots-disallow"
        res["log"] = s.log
        return res

    shopify_url = base + "/products.json?limit=250"
    with _STATE_LOCK:
        prior_shopify = copy.deepcopy(state.get(shopify_url)) if isinstance(state, dict) else None
    st, body, hdrs = s.get_conditional(shopify_url, state_entry=prior_shopify)
    if st == 304 and isinstance(state, dict):
        rec_out = reconcile_offers_state(shopify_url, 304, [], hdrs, state, now=now_fn())
        res["conditional_status"][shopify_url] = rec_out["status"]
        if rec_out["offers"]:
            res["offers"] += rec_out["offers"]
            res["shopify"] = True
    elif st == 200 and body.lstrip().startswith('{"products"'):
        try:
            offs = offers_from_shopify(json.loads(body), base, d, shopify_url)
            # currency: Shopify /products.json has none; read it from one product's JSON-LD (1 request)
            if offs:
                st2, pg = s.get(offs[0]["url"].split("?")[0])
                ld = offers_from_jsonld(pg or "", offs[0]["url"], d)
                cur = next((o["cur"] for o in ld if o.get("cur")), None)
                for o in offs:
                    o["cur"] = cur
                    o["cur_src"] = "jsonld-same-store" if cur else None
                combined = [o for o in offs if o["cur"]] + ld
                if isinstance(state, dict):
                    rec_out = reconcile_offers_state(shopify_url, 200, combined, hdrs, state, now=now_fn())
                    res["conditional_status"][shopify_url] = rec_out["status"]
                    res["offers"] += rec_out["offers"]
                else:
                    res["offers"] += combined
                res["shopify"] = True
        except Exception:
            res["why"] = "shopify-parse"
    elif st == 429:
        res["why"] = "http-429"
        res["log"] = s.log
        return res

    if not res["offers"]:
        sm = []
        for l in txt.splitlines():
            if not l.lower().startswith("sitemap:"):
                continue
            nu = _normalize_site_url(l.split(":", 1)[1].strip(), base, d, allow_xml=True)
            if nu and nu not in sm:
                sm.append(nu)
            if len(sm) >= 3:
                break
        if not sm:
            sm = [base + "/sitemap.xml"]
        urls = []
        for u in sm:
            if len(urls) >= 6 or s.n >= 5:
                break
            st, x = s.get(u, 8_000_000)
            if st != 200:
                continue
            locs = _locs(x, base, d, allow_xml=True)
            subs = [l for l in locs if re.search(r"\.xml(\.gz)?$", l, re.I)]
            if subs and not any(PRODUCT_URL.search(l) for l in locs if l not in subs):
                prod = [l for l in subs if re.search(r"product|pdp|item|sku|shop", l, re.I)]
                if not prod:
                    continue
                st, subx = s.get(prod[0], 8_000_000)
                product_locs = _locs(subx, base, d, allow_xml=False) if st == 200 else []
            else:
                product_locs = _locs(x, base, d, allow_xml=False)
            urls += [l for l in product_locs if PRODUCT_URL.search(l) and not l.endswith((".xml", ".gz"))][:8]
        if len(urls) < 3 and s.n < MAX_REQ - 2:
            st, hp = s.get(base + "/")
            if st == 200:
                res["offers"] += offers_from_jsonld(hp, base + "/", d)
                hrefs, seen_h = [], set()
                for h in _ANCHOR_HREF.findall(hp or ""):
                    nu = _normalize_site_url(html.unescape(h), base, d, allow_xml=False)
                    if not nu or nu in seen_h:
                        continue
                    if not PRODUCT_URL.search(urlparse(nu).path) or FOREIGN.search(nu):
                        continue
                    seen_h.add(nu)
                    hrefs.append(nu)
                urls += hrefs[:6]
        for u in urls[:MAX_REQ]:
            if s.n >= MAX_REQ:
                break
            with _STATE_LOCK:
                prior_u = copy.deepcopy(state.get(u)) if isinstance(state, dict) else None
            st, pg, uhdrs = s.get_conditional(u, state_entry=prior_u)
            if st in (403, 429):
                res["why"] = f"http-{st}"
                break
            if st == 304 and isinstance(state, dict):
                rec_out = reconcile_offers_state(u, 304, [], uhdrs, state, now=now_fn())
                res["conditional_status"][u] = rec_out["status"]
                res["offers"] += rec_out["offers"]
            elif st == 200:
                parsed = offers_from_jsonld(pg, u, d) or offers_from_meta(pg, u, d)
                if isinstance(state, dict):
                    rec_out = reconcile_offers_state(u, 200, parsed, uhdrs, state, now=now_fn())
                    res["conditional_status"][u] = rec_out["status"]
                    res["offers"] += rec_out["offers"]
                else:
                    res["offers"] += parsed

    ts = now_fn()
    for o in res["offers"]:
        if "t" not in o:
            o["t"] = ts
        o["checked_at"] = ts
        o["match_conf"] = None
    res["log"] = s.log
    if not res["offers"] and not res["why"]:
        res["why"] = "no-structured-offers"
    return res


def crawl_safe(rec, state=None, sleep_fn=time.sleep, now_fn=iso, crawl_fn=crawl):
    """Run one store. Unexpected exceptions become an error record so the batch continues."""
    try:
        return crawl_fn(rec, state=state, sleep_fn=sleep_fn, now_fn=now_fn)
    except Exception as e:
        domain = (rec.get("d") or rec.get("domain")) if isinstance(rec, dict) else None
        try:
            checked = now_fn()
        except Exception:
            checked = iso()
        return {"domain": domain, "offers": [], "why": f"error-{type(e).__name__}", "checked_at": checked, "log": []}


def run_batch(recs, out_path, state_path=None, max_workers=16, crawl_fn=crawl):
    """Crawl recs concurrently. Collected validator state is always saved, including on error."""
    state = load_state(state_path) if state_path else None
    try:
        with cf.ThreadPoolExecutor(max_workers) as ex, open(out_path, "w") as f:
            for r in ex.map(lambda rec: crawl_safe(rec, state=state, crawl_fn=crawl_fn), recs):
                f.write(json.dumps(r) + "\n")
                f.flush()
                print(r["domain"], len(r["offers"]), r["why"], flush=True)
    finally:
        if state_path and state is not None:
            save_state(state_path, state)


if __name__ == "__main__":
    args = sys.argv[1:]
    state_path = None
    if "--state" in args:
        idx = args.index("--state")
        state_path = args[idx + 1]
        args = args[:idx] + args[idx + 2:]
    recs = [json.loads(l) for l in open(args[0])]
    recs = [r for r in recs if r.get("status", "crawled") == "crawled"]
    if len(args) > 2 and args[2].startswith("@"):
        recs = [r for r in recs if r["d"] in set(open(args[2][1:]).read().split())]
    elif len(args) > 2:
        recs = [r for r in recs if r["d"] in set(args[2].split(","))]
    run_batch(recs, args[1], state_path=state_path)
