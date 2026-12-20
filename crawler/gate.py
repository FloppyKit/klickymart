#!/usr/bin/env python3
"""The single fetch gate for every crawler, probe, payment-icon and drain fetch.

Every outbound HTTP(S) request made by this crawler goes through `check(url)`:
  1. robots.txt first (our UA token). A robots error, 403 or timeout counts as disallow.
  2. the stored terms verdict for the domain (records, tos.jsonl files, gate_blocklist.json):
     - tos "ok" and status crawled           -> any public page allowed (still robots-checked)
     - blocked-tos / bans-automation / error / agents-not-welcome / explicitly "unknown" -> REFUSED (robots.txt only)
     - no terms verdict yet (no terms page, or never checked) -> not a block. Public pages are allowed.
       Robots.txt still applies. A later bans-automation verdict refuses the shop from then on.
`install()` enforces this at the lowest layers (urllib OpenerDirector.open, and Playwright document navigations via a context
route), and ua.py calls it, so every module that imports the UA is gated. Non-store API hosts (our own site, RDAP) are
allowlisted. OpenRouter is allowlisted only on a real /api/ path (llm.py). Dot-segments, percent-encoded dots, and backslashes are not that path; those openrouter.ai URLs use the stored terms verdict.
Refusals raise GateRefused and are appended to out/runs/gate-refusals.log.
"""
import glob, ipaddress, json, os, re, socket, threading, time, urllib.parse, urllib.request, urllib.robotparser

HERE = os.path.dirname(os.path.abspath(__file__))
O = lambda *p: os.path.join(HERE, "out", *p)
DATA_RECORDS = os.path.join(os.path.dirname(HERE), "data", "records.ndjson")
UA_TOKEN = "FloppyKitMapBot"
# P1-1: exact non-store API hosts, https only (no prefix/suffix matching). Callers: llm.py (openrouter.ai /api/ only;
# the site itself is blocked-tos / bans-automation), pending_sites.py / ucp quote / submit queue (klickymart.com, www. is
# stripped by host_of), trust.py (rdap.org, whose IANA bootstrap redirects .com/.net -> rdap.verisign.com and .org ->
# rdap.publicinterestregistry.org).
API_HOSTS = frozenset({"openrouter.ai", "klickymart.com", "rdap.org", "rdap.verisign.com", "rdap.publicinterestregistry.org"})
# openrouter.ai is the chat API only on a literal /api/ path. A prefix match is not enough:
# /api/../models and /api/%2e%2e/models normalize off /api/ and must use the stored verdict.
API_PATH_HOSTS = frozenset({"openrouter.ai"})
TERMS_PATH = re.compile(r"(?i)^/(policies/terms|pages/terms|terms|tos|legal|conditions|terms[-_]of[-_](service|use|sale)|terms[-_]and[-_]conditions|policies)(/|[-_.a-z]*)?")
REFUSE_STATUS = {"blocked-tos", "error", "agents-not-welcome", "unknown", "robots-disallowed"}
REFUSE_TOS = {"bans-automation", "unknown", "error"}

class GateRefused(Exception):
    pass

_lock = threading.RLock()
_verdicts = None
_robots = {}
_bypass = threading.local()

# KIMI-007 egress primitives live in egress.py (public repo, single implementation); gate.py adds robots + terms on top.
import egress as _egress  # noqa: E402

def public_host(host, resolve=None):
    return _egress.public_host(host, resolve)

def egress_check(url):
    try: _egress.egress_check(url)
    except _egress.EgressRefused as e: _refuse(url, str(e), cause=e)

def host_of(url):
    h = (urllib.parse.urlsplit(url).hostname or "").lower()
    return h[4:] if h.startswith("www.") else h

def _norm_domain(domain):
    """Consistent verdict key: strip, lowercase, drop a single leading www."""
    d = (domain or "").strip().lower()
    return d[4:] if d.startswith("www.") else d

def _is_refusal(status, tos):
    return bool(status in REFUSE_STATUS or tos in REFUSE_TOS)

def _load():
    """Latest verdict per domain. Fail-closed precedence: tracked data/records.ndjson, then the latest local
    records.v*.jsonl, then tos.jsonl. A non-refusal never downgrades an existing refusal. The blocklist always wins."""
    v = {}
    # 1. Tracked baseline. Later lines may replace earlier ones, but never downgrade a refusal to a non-refusal.
    if os.path.exists(DATA_RECORDS):
        for l in open(DATA_RECORDS):
            if not l.strip(): continue
            r = json.loads(l)
            d = _norm_domain(r.get("d") or r.get("domain"))
            if not d: continue
            entry = {"status": r.get("status"), "tos": r.get("tos"), "src": "data/records.ndjson"}
            cur = v.get(d)
            if cur and _is_refusal(cur.get("status"), cur.get("tos")) and not _is_refusal(entry["status"], entry["tos"]): continue
            v[d] = entry
    # 2. Latest local crawl records. A non-refusal must not clear a tracked (or earlier) refusal.
    recs = sorted(glob.glob(O("records.v*.jsonl")), key=lambda p: int(re.search(r"records\.v(\d+)", p).group(1)))
    for p in recs[-1:]:
        for l in open(p):
            if not l.strip(): continue
            r = json.loads(l)
            d = _norm_domain(r.get("d") or r.get("domain"))
            if not d: continue
            entry = {"status": r.get("status"), "tos": r.get("tos"), "src": os.path.basename(p)}
            cur = v.get(d)
            if cur and _is_refusal(cur.get("status"), cur.get("tos")) and not _is_refusal(entry["status"], entry["tos"]): continue
            v[d] = entry
    # 3. Local ToS overrides. Keep the previous rule, but never downgrade a hard refusal status or
    # non-unknown REFUSE_TOS (bans-automation, error) to "ok".
    for p in sorted(glob.glob(O("*", "tos.jsonl"))):
        for l in open(p):
            if not l.strip(): continue
            t = json.loads(l)
            d = _norm_domain(t.get("d") or t.get("domain"))
            if not d or not t.get("tos"): continue
            cur = v.setdefault(d, {"status": None, "tos": None, "src": None})
            new_tos = t["tos"]
            if cur.get("tos") in (None, "unknown") or new_tos in REFUSE_TOS:
                if new_tos == "ok" and (cur.get("status") in REFUSE_STATUS or cur.get("tos") in ("bans-automation", "error")): continue
                cur.update(tos=new_tos, src=os.path.relpath(p, HERE))
    # 4. Hard blocklist always wins.
    bl = os.path.join(HERE, "gate_blocklist.json")
    if os.path.exists(bl):
        for d, why in json.load(open(bl)).items():
            nd = _norm_domain(d)
            if not nd: continue
            v[nd] = {"status": "blocked-tos", "tos": "bans-automation", "src": "gate_blocklist.json", "why": why}
    return v

def verdict(domain):
    global _verdicts
    with _lock:
        if _verdicts is None: _verdicts = _load()
        return _verdicts.get(_norm_domain(domain))

def reload():
    global _verdicts
    with _lock: _verdicts = None; _robots.clear()

def _robots_ok(url):
    sp = urllib.parse.urlsplit(url); base = f"{sp.scheme}://{sp.netloc}"
    with _lock:
        rp = _robots.get(base)
    if rp is None:
        rp = urllib.robotparser.RobotFileParser()
        try:
            _bypass.on = True
            from ua import UA
            req = urllib.request.Request(base + "/robots.txt", headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=20) as r:
                rp.parse(r.read().decode("utf-8", "replace").splitlines())
        except urllib.error.HTTPError as e:
            if e.code == 404: rp.parse([])          # no robots.txt: allowed
            else: rp = False                         # 403/5xx: treat as disallow
        except Exception:
            rp = False                               # timeout/network error: treat as disallow
        finally:
            _bypass.on = False
        with _lock: _robots[base] = rp
    return bool(rp) and rp.can_fetch(UA_TOKEN, url)

def _has_dot_segment(path):
    return any(seg in (".", "..") for seg in re.split(r"[/\\]", path or ""))

def _literal_api_path(path):
    """True only for a real /api/ path. Dot-segments, percent-encoded dots, and backslashes can
    normalize off /api/ (the proxy vets the host only). Those are not the chat API."""
    raw = path or ""
    if not raw.startswith("/api/"):
        return False
    low = raw.lower()
    if "\\" in raw or "%5c" in low or "%2e" in low:
        return False
    decoded = raw
    for _ in range(3):  # raw, once-decoded, and double-encoded (%252e)
        if _has_dot_segment(decoded) or "\\" in decoded:
            return False
        nxt = urllib.parse.unquote(decoded)
        if nxt == decoded:
            break
        decoded = nxt
        if "%2e" in decoded.lower() or "%5c" in decoded.lower():
            return False
    return True

def check(url, purpose="page"):
    """Raise GateRefused unless this fetch is allowed. Returns the reason string when allowed."""
    egress_check(url)  # KIMI-007: before everything, including the internal robots fetch and API hosts
    if getattr(_bypass, "on", False): return "internal robots fetch"
    sp = urllib.parse.urlsplit(url)
    if sp.scheme not in ("http", "https"): return "non-http"
    h = host_of(url)
    if h in API_HOSTS and (h not in API_PATH_HOSTS or _literal_api_path(sp.path)):
        if sp.scheme != "https": _refuse(url, "api host over plain http")
        return "api host"
    if sp.path == "/robots.txt": return "robots.txt"
    v = verdict(h)
    status, tos = (v or {}).get("status"), (v or {}).get("tos")
    if status in REFUSE_STATUS or tos in REFUSE_TOS:
        _refuse(url, f"stored verdict status={status} tos={tos} ({(v or {}).get('src')})")
    # Matt 2026-12-18: no terms page is not a block. A missing verdict allows
    # public pages (robots.txt still applies). A stored prohibition still refuses above.
    # If a later terms check finds bans-automation, that verdict blocks from then on.
    discovery = False if tos in (None, "ok") else True
    if discovery and not (sp.path in ("", "/") or TERMS_PATH.match(sp.path or "/") or _override_terms_url(url)):
        _refuse(url, f"no terms verdict yet (status={status} tos={tos}): only robots.txt, the home page and terms pages may be fetched")
    if not _robots_ok(url):
        _refuse(url, "robots.txt disallows (or robots.txt errored/timed out)")
    return "allowed (terms ok)" if not discovery else "allowed (terms discovery)"

_override = None
def _override_terms_url(url):
    """Exact terms URLs hand-found by web search (tos_urls.override.json) count as terms pages during discovery.
    Exact match only (scheme+host+path, no query); robots.txt is still checked after this."""
    global _override
    if _override is None:
        p = os.path.join(HERE, "tos_urls.override.json"); _override = set()
        if os.path.exists(p):
            for d, e in json.load(open(p)).items():
                for u in (e or {}).get("urls", []):
                    q = urllib.parse.urlsplit(u); _override.add((q.netloc.lower(), q.path.rstrip("/")))
    q = urllib.parse.urlsplit(url)
    return (q.netloc.lower(), q.path.rstrip("/")) in _override

def redact(s):
    """One redact helper (egress.redact) for both the refusal url and its reason text."""
    return _egress.redact(s)

def _refuse(url, why, cause=None):
    url, why = redact(url), redact(why)  # R-C-006 / P2-1: never write captured tokens to the refusal log or exception text
    os.makedirs(O("runs"), exist_ok=True)
    with open(O("runs", "gate-refusals.log"), "a") as f:
        f.write(json.dumps({"t": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "url": url, "why": why}) + "\n")
    raise GateRefused(f"{url}: {why}") from cause

def vetted_addr(host, url=None):
    """R-C-003: one vetted public address (egress.vetted_addr); refusals are logged redacted and raised as GateRefused."""
    try: return _egress.vetted_addr(host, url)
    except _egress.EgressRefused as e: _refuse(url or f"https://{host}/", str(e), cause=e)

def start_egress_proxy():
    """One pinning proxy per process, shared with egress.install() (egress.start_egress_proxy)."""
    return _egress.start_egress_proxy()

_installed = False
def install():
    """Patch the fetch layers once per process. Idempotent."""
    global _installed
    with _lock:
        if _installed: return
        # d1: start the proxy first and mark installed only after every layer is patched, so a failure raises and the
        # next install() retries (each patch is itself guarded against double-wrapping).
        proxy = start_egress_proxy()  # R-C-001/002/003: every byte the crawler sends goes through the pinning proxy
        if not getattr(urllib.request.OpenerDirector.open, "_km_gated", False):
            orig_open = urllib.request.OpenerDirector.open
            def gated_open(self, fullurl, *a, **k):
                check(fullurl.full_url if isinstance(fullurl, urllib.request.Request) else fullurl)
                return orig_open(self, fullurl, *a, **k)
            gated_open._km_gated = True
            urllib.request.OpenerDirector.open = gated_open
        _install_playwright(proxy)
        _installed = True

def _force_block_sw(k):
    """d3: always block service workers; a caller asking for 'allow' is overridden (and logged)."""
    if k.get("service_workers") not in (None, "block"):
        import sys; print(f"gate: service_workers={k['service_workers']!r} overridden to 'block'", file=sys.stderr)
    k["service_workers"] = "block"

def _install_playwright(proxy):
    import importlib.util
    try:
        from playwright.sync_api._generated import Browser, BrowserContext, BrowserType, APIRequestContext
    except ImportError:
        # d2: no playwright at all -> nothing to gate. Playwright present but its API failed to import -> refuse loudly
        # rather than leave the browser ungated.
        if importlib.util.find_spec("playwright") is None: return
        raise
    if getattr(BrowserType, "_km_gated", False): return
    # Force the browser (and its contexts' APIRequestContext) through the proxy, loopback included.
    def _proxied(k):
        k = dict(k); k.setdefault("proxy", {"server": proxy})
        k["args"] = list(k.get("args") or []) + ["--proxy-bypass-list=<-loopback>"]
        return k
    for name in ("launch", "launch_persistent_context"):
        orig_l = getattr(BrowserType, name)
        def wrap_l(self, *a, __orig=orig_l, **k): return __orig(self, *a, **_proxied(k))
        setattr(BrowserType, name, wrap_l)
    # R-C-001: ctx.request.* also runs the full gate (terms + egress) on the first URL; hops go via the proxy.
    for name in ("get", "post", "head", "fetch", "put", "delete", "patch"):
        orig_r = getattr(APIRequestContext, name, None)
        if orig_r is None: continue
        def wrap_r(self, url_or_request, *a, __orig=orig_r, **k):
            check(url_or_request if isinstance(url_or_request, str) else getattr(url_or_request, "url", str(url_or_request)))
            return __orig(self, url_or_request, *a, **k)
        setattr(APIRequestContext, name, wrap_r)
    def route_handler(route):
        req = route.request
        try:
            if req.resource_type == "document" or req.is_navigation_request(): check(req.url)
            else: egress_check(req.url)  # KIMI-007: subresources, XHR, websockets: public hosts only
        except GateRefused: return route.abort("blockedbyclient")
        return route.continue_()
    def gate_ctx(ctx):
        if not getattr(ctx, "_km_gated", False):
            ctx.route("**/*", route_handler); ctx._km_gated = True
        return ctx
    for cls, name in ((Browser, "new_context"), (BrowserType, "launch_persistent_context")):
        orig = getattr(cls, name)
        def wrap(self, *a, __orig=orig, **k):
            _force_block_sw(k)   # d3: service workers would bypass ctx.route (robots/terms)
            return gate_ctx(__orig(self, *a, **k))
        setattr(cls, name, wrap)
    orig_np = Browser.new_page
    def new_page(self, *a, **k):
        _force_block_sw(k)   # d3: Browser.new_page makes its own context
        p = orig_np(self, *a, **k); gate_ctx(p.context); return p
    Browser.new_page = new_page
    from playwright.sync_api._generated import Page
    orig_goto = Page.goto
    def goto(self, url, *a, **k):
        check(url); r = orig_goto(self, url, *a, **k)
        egress_check(self.url)  # KIMI-007: the final URL after redirects must be public too
        return r
    Page.goto = goto
    BrowserType._km_gated = True   # only after every playwright layer is patched
