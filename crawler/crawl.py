#!/usr/bin/env python3
"""FloppyKitMapBot crawler. Policy: honest UA, robots.txt honored, no login, no orders,
no captcha solving, no stealth, stop at walls and record them (rubric v0.2 `ar`).
Usage: python crawl.py sites.json [--out out] [--batch 25] [--offset 0] [--force] [--only d1,d2]
--force ignores the resume cache (domains already in records.jsonl) and replaces their records.
--only restricts the run to the named domains (applied before --offset/--batch)."""
import json, re, sys, time, hashlib, argparse, os
from urllib.parse import urljoin, urlparse, unquote
from playwright.sync_api import sync_playwright
from extract import extract_payments, scope_split, utc_now_iso
EVIDENCE_TEXT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out", "evidence-text")  # content-addressed <evidence_sha>.txt (git-ignored)
from url_redact import redact, redact_str, clean_url  # R-C-006: redact at write time, not only before signing
from egress import egress_check, install as _egress_install
_egress_install()  # KIMI-007: every Playwright context/goto in crawl.py and tos.py goes through the egress guard

from ua import UA   # single UA (Agent/KlickyBot token); importing ua also installs gate.py. bot info + opt-out page (site/bot/index.html)
UA_TOKEN = "FloppyKitMapBot"
AI_UAS = ["GPTBot","ChatGPT-User","OAI-SearchBot","ClaudeBot","Claude-User","anthropic-ai","PerplexityBot",
          "Google-Extended","CCBot","Grok","Grok-User","Applebot-Extended","Bytespider","Amazonbot"]
PACE = 3.0          # seconds between requests to one site
MAX_PAGES = 6       # per site
NAV_TIMEOUT = 30000
HELP_RX = re.compile(r"(?i)\b(payment|ways to pay|pay(ing)? with|accepted|bitcoin|crypto|lightning|faq|help)\b")
WALL_TITLES = [("cf", r"(?i)just a moment|attention required|cloudflare"),
               ("ak", r"(?i)^access denied$"),
               ("px", r"(?i)robot or human|press & hold|px-captcha"),
               ("cap!", r"(?i)captcha|are you a robot|verify you are human|robot check")]

def now(): return int(time.time())

UGC_SEL = ("[itemprop=review],[itemtype*='schema.org/Review'],[data-testid*=review i],[id*=review i],"
           "[class*=review i]:not([class*=preview i]),[class*=testimonial i],[class*=trustpilot i],[id*=comments i],"
           "[class*=comment i],[class*=question-answer i],[class*=questions-answers i],[id*=questions i][id*=answers i],[data-hook*=review i],[class*=yotpo i],[class*=judgeme i],[class*=bazaarvoice i],[id*=bazaarvoice i]")
MARK_JS = """() => { const sel = %s; const els = [...document.querySelectorAll(sel)];
  const top = els.filter(e => !els.some(o => o !== e && o.contains(e)));
  for (const e of top) { if (!e.parentNode || e === document.body) continue;
    const a = document.createElement('div'); a.textContent = '[ugc-start]';
    const b = document.createElement('div'); b.textContent = '[ugc-end]';
    e.parentNode.insertBefore(a, e); e.parentNode.insertBefore(b, e.nextSibling); } }""" % json.dumps(UGC_SEL)
# collapsed accordions/tabs: textContent of hidden blocks, with the nearest heading/toggle emitted as a '## ' line
# so the extractor can scope items (e.g. an 'In store' accordion). UGC containers are tagged too.
HIDDEN_JS = """() => { const out = []; const ugcSel = %s;
  for (const e of document.querySelectorAll('h1,h2,h3,h4,summary,button[aria-expanded],[role=tab],li,p,dd,td')) {
    const t = e.textContent.replace(/\\s+/g,' ').trim(); if (t.length <= 3) continue;
    const isHead = /^(H[1-4]|SUMMARY|BUTTON)$/.test(e.tagName) || e.getAttribute('role') === 'tab';
    if (isHead) { if (t.length < 80) out.push('## ' + t); continue; }
    if (e.offsetParent) continue;
    if (e.closest(ugcSel)) { out.push('[ugc-start]', t, '[ugc-end]'); continue; }
    out.push(t); }
  const seen = new Set(); return out.filter(x => x.startsWith('[ugc') || x.startsWith('## ') || (!seen.has(x) && seen.add(x))); }""" % json.dumps(UGC_SEL)

class Rfc9309Robots:
    """RFC 9309 robots matcher: path+query, longest match, * and $, Allow wins equal-length ties.

    User-agent groups: the longest case-insensitive product-token substring wins; `*` is the fallback.
    Rule and URL are percent-decoded the same way before comparison. `can_fetch` matches RobotFileParser.
    """
    def __init__(self):
        self.groups = []  # [(agents: list[str], rules: list[(allow: bool, pattern: str)])]

    def parse(self, lines):
        groups, agents, rules = [], [], []
        def flush():
            if agents:
                groups.append((list(agents), list(rules)))
            agents.clear(); rules.clear()
        for raw in lines or []:
            line = _robots_strip_comment(raw).strip()
            if not line:
                continue
            m = re.match(r"(?i)^(user-agent|allow|disallow)\s*:\s*(.*)$", line)
            if not m:
                continue
            kind, val = m.group(1).lower(), m.group(2).strip()
            if kind == "user-agent":
                if rules:
                    flush()
                agents.append(val or "*")
            else:
                if not agents:
                    agents.append("*")
                if val == "":
                    continue  # empty Allow/Disallow is ignored (not a match-all disallow)
                rules.append((kind == "allow", _robots_norm_rule(val)))
        flush()
        self.groups = groups

    def can_fetch(self, useragent, url):
        rules = _robots_rules_for(self.groups, useragent or "")
        path, path_query = _robots_url_target(url)
        if path is None:
            return False
        best_len, best_allow, matched = -1, True, False
        for allow, pattern in rules:
            if not _robots_rule_matches(pattern, path, path_query):
                continue
            length = len(pattern)
            if not matched or length > best_len:
                best_len, best_allow, matched = length, allow, True
            elif length == best_len and allow:
                best_allow = True  # equal length: Allow wins over Disallow
        return True if not matched else best_allow

def _robots_strip_comment(line):
    out = []
    for i, ch in enumerate(line or ""):
        if ch == "#" and (i == 0 or (line[i - 1].isspace())):
            break
        out.append(ch)
    return "".join(out)

def _robots_norm_rule(rule):
    rule = unquote(rule or "")
    if rule.endswith("$") and len(rule) > 1:
        body, end = rule[:-1], "$"
    else:
        body, end = rule, ""
    if body and not body.startswith("/") and not body.startswith("*"):
        body = "/" + body
    return body + end

def _robots_url_target(url):
    try:
        parsed = urlparse(url or "")
    except Exception:
        return None, None
    path = unquote(parsed.path or "") or "/"
    if not path.startswith("/"):
        path = "/" + path
    query = unquote(parsed.query or "")
    path_query = path + ("?" + query if query else "")
    return path, path_query

def _robots_rule_matches(pattern, path, path_query):
    if not pattern:
        return False
    end = pattern.endswith("$")
    body = pattern[:-1] if end else pattern
    # A `?` rule has to see the query. `$` alone still anchors the path (RFC end-of-match).
    target = path_query if "?" in body else (path if end else path_query)
    parts = []
    for ch in body:
        parts.append(".*" if ch == "*" else re.escape(ch))
    rx = "^" + "".join(parts) + ("$" if end else "")
    return re.match(rx, target) is not None

def _robots_rules_for(groups, useragent):
    ua = useragent or ""
    best, chosen = -1, []
    star = []
    for agents, rules in groups:
        specific = [a for a in agents if a and a != "*"]
        if any(a == "*" for a in agents) or not specific:
            if not specific:
                star.extend(rules)
                continue
        hit = 0
        for agent in specific:
            token = agent.strip()
            if token and token.lower() in ua.lower():
                hit = max(hit, len(token))
        if hit and hit > best:
            best, chosen = hit, list(rules)
        elif hit and hit == best:
            chosen.extend(rules)
        if any(a == "*" for a in agents) and not hit:
            star.extend(rules)
    if best >= 0:
        return chosen
    return star

def _robots_matcher_assertions():
    shopify = """User-agent: *
Allow: /
Disallow: /cart/
Disallow: /checkout
Disallow: /checkouts/
"""
    rp = Rfc9309Robots(); rp.parse(shopify.splitlines())
    assert rp.can_fetch("FloppyKitMapBot", "https://shop.example/")
    assert rp.can_fetch("FloppyKitMapBot", "https://shop.example/products/hat")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/checkout")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/checkout/contact")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/checkouts/cn/secret")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/cart/")
    assert rp.can_fetch("KlickyMartBot", "https://shop.example/products/hat")
    woo = "User-agent: *\nDisallow: /*add-to-cart=*\n"
    rp = Rfc9309Robots(); rp.parse(woo.splitlines())
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/?add-to-cart=12")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/product/hat?add-to-cart=99")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/?add-to-cart%3D12")
    assert rp.can_fetch("FloppyKitMapBot", "https://shop.example/product/hat")
    qend = "User-agent: *\nDisallow: /*?add-to-cart=*$\n"
    rp = Rfc9309Robots(); rp.parse(qend.splitlines())
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/?add-to-cart=12")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/product/hat?add-to-cart=99")
    assert rp.can_fetch("FloppyKitMapBot", "https://shop.example/product/hat")
    assert rp.can_fetch("FloppyKitMapBot", "https://shop.example/?ref=cart")
    end = "User-agent: *\nAllow: /\nDisallow: /checkout$\n"
    rp = Rfc9309Robots(); rp.parse(end.splitlines())
    assert not rp.can_fetch("KlickyMartBot", "https://shop.example/checkout")
    assert rp.can_fetch("KlickyMartBot", "https://shop.example/checkout/")
    assert rp.can_fetch("KlickyMartBot", "https://shop.example/checkouts")
    tie = "User-agent: *\nDisallow: /foo\nAllow: /foo\n"
    rp = Rfc9309Robots(); rp.parse(tie.splitlines())
    assert rp.can_fetch("FloppyKitMapBot", "https://shop.example/foo")
    longer = "User-agent: *\nDisallow: /foo\nAllow: /foo/public\n"
    rp = Rfc9309Robots(); rp.parse(longer.splitlines())
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/foo/secret")
    assert rp.can_fetch("FloppyKitMapBot", "https://shop.example/foo/public")
    groups = """User-agent: KlickyMartBot
Allow: /
Disallow: /private

User-agent: *
Disallow: /
"""
    rp = Rfc9309Robots(); rp.parse(groups.splitlines())
    assert rp.can_fetch("KlickyMartBot", "https://shop.example/products/hat")
    assert not rp.can_fetch("KlickyMartBot", "https://shop.example/private")
    assert not rp.can_fetch("OtherBot", "https://shop.example/")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/products/hat")
    enc = "User-agent: *\nDisallow: /foo%20bar\n"
    rp = Rfc9309Robots(); rp.parse(enc.splitlines())
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/foo%20bar")
    assert not rp.can_fetch("FloppyKitMapBot", "https://shop.example/foo bar")
    empty = Rfc9309Robots(); empty.parse([])
    assert empty.can_fetch("FloppyKitMapBot", "https://shop.example/cart")
    blocked = Rfc9309Robots(); blocked.parse(["User-agent: *", "Disallow: /"])
    assert not blocked.can_fetch("FloppyKitMapBot", "https://shop.example/")

def robots_matcher_self_test():
    """Refuse to run if the RFC 9309 matcher disagrees with the built-in fixtures."""
    try:
        _robots_matcher_assertions()
    except Exception as e:
        raise RuntimeError("RFC 9309 robots matcher self-test failed: %s" % e) from e

robots_matcher_self_test()

def load_robots(ctx, base):
    rp = Rfc9309Robots(); info = {"status": None, "ai_rules": []}
    try:
        egress_check(base + "/robots.txt")  # KIMI-007: refused -> err status -> treated as Disallow
        r = ctx.request.get(base + "/robots.txt", timeout=20000, max_redirects=5)
        info["status"] = r.status; txt = r.text() if r.ok else ""
    except Exception as e:
        info["status"] = f"err:{type(e).__name__}"; txt = ""
    if info["status"] == 200:
        rp.parse(txt.splitlines())
        # named AI-agent groups that disallow "/" entirely
        groups = re.split(r"(?im)^(?=user-agent:)", txt)
        for ua in AI_UAS:
            for g in groups:
                if re.search(rf"(?im)^user-agent:\s*{re.escape(ua)}\s*$", g):
                    if re.search(r"(?im)^disallow:\s*/\s*$", g): info["ai_rules"].append(ua+":/")
                    elif re.search(r"(?im)^disallow:\s*\S", g): info["ai_rules"].append(ua+":partial")
        info["raw_sha"] = hashlib.sha256(txt.encode()).hexdigest()
    elif isinstance(info["status"], int) and 400 <= info["status"] < 500 and info["status"] not in (401, 403):
        rp.parse([])            # no robots = allowed
    else:
        rp.parse(["User-agent: *", "Disallow: /"])   # 401/403/5xx/error: treat as disallow (conservative)
    return rp, info

def detect_wall(page, status, title, html):
    for code, rx in WALL_TITLES:
        if re.search(rx, title or ""): return code
    if status in (403, 429, 503):
        if "cf-chl" in html or "challenge-platform" in html: return "cf"
        if "edgesuite.net" in html or "Reference&#32;&#35;" in html: return "ak"
        return str(status)
    # visible captcha widgets (not just a script tag); also short HTTP 200 WAF bodies
    try: body_text = page.inner_text("body") or ""
    except Exception: body_text = ""
    body_len = len(body_text)
    if status == 200 and body_len < 500 and re.search(r"(?i)\baccess denied\b|you don't have permission to access|you don’t have permission to access", body_text):
        return "ak"
    for sel, code in [("iframe[src*='recaptcha'][src*='anchor']","cap!" if body_len < 600 else None),("iframe[src*='hcaptcha']","cap!"),
                      ("iframe[src*='challenges.cloudflare.com']","cf"),("#px-captcha","px")]:
        try:
            el = page.query_selector(sel)
            if el and el.is_visible() and code: return code
        except Exception: pass
    return None

def passive_flags(html):
    f = []
    if re.search(r"(?i)perimeterx|px-cdn|px-cloud", html): f.append("px")
    if re.search(r"(?i)recaptcha|hcaptcha|turnstile|CAPTCHA_ENABLED", html): f.append("cap")
    return f

def visit(ctx, site, url, step, ev_dir, rec):
    page = ctx.new_page(); res = {"url": url, "step": step}
    try:
        resp = page.goto(url, wait_until="domcontentloaded", timeout=NAV_TIMEOUT)
        try: page.wait_for_load_state("networkidle", timeout=8000)
        except Exception: pass
        status = resp.status if resp else None
        title = page.title(); html = page.content()
        res.update(status=status, title=title[:120], final=page.url)
        wall = detect_wall(page, status, title, html)
        if wall:
            shot = f"{ev_dir}/{site['d']}_{step}.png"; page.screenshot(path=shot, full_page=False)
            rec["ar"].append({"c": wall, "at": step, "ev": url, "n": f"HTTP {status}; title '{title[:60]}'",
                              "shot": os.path.basename(shot), "shot_sha": hashlib.sha256(open(shot,'rb').read()).hexdigest()})
            res["wall"] = wall; return res, None, None
        for fl in passive_flags(html):
            if not any(a["c"] == fl for a in rec["ar"]):
                rec["ar"].append({"c": fl, "at": step, "ev": url, "n": "script/flag present; not served"})
        page.evaluate(MARK_JS)   # local DOM annotation only: wraps review/Q&A/comment blocks in [ugc-start]/[ugc-end] lines
        text = page.inner_text("body")[:400000]
        # collapsed accordions/tabs: include textContent of block elements (marked) so FAQ answers are readable
        hidden = page.evaluate(HIDDEN_JS)
        if hidden: text += "\n[collapsed]\n" + "\n".join(dict.fromkeys(hidden))
        os.makedirs(os.path.join(os.path.dirname(ev_dir), "text"), exist_ok=True)
        open(os.path.join(os.path.dirname(ev_dir), "text", f"{site['d']}_{step}_{hashlib.sha1(url.encode()).hexdigest()[:8]}.txt"), "w").write(redact_str(clean_url(url)) + "\n" + title + "\n\n" + redact_str(text))
        res["chars"] = len(text)
        links = [(a.get("text") or "", a.get("href")) for a in page.eval_on_selector_all(
            "a[href]", "els=>els.map(e=>({text:e.innerText.trim().slice(0,80),href:e.href}))")]
        if len(text.strip()) < 200 and step in ("help", "pdp"):
            rec["ar"].append({"c": "js", "at": step, "ev": url, "n": "rendered text <200 chars"})
        return res, text, links
    except Exception as e:
        res.update(error=type(e).__name__, msg=str(e)[:160])
        if "Timeout" in type(e).__name__ or "ERR_" in str(e):
            rec["ar"].append({"c": "tarpit" if "Timeout" in type(e).__name__ else "net", "at": step, "ev": url, "n": str(e)[:100]})
        return res, None, None
    finally:
        page.close()

VANTAGE = {"ip": "single-datacenter", "n": "all requests from one cloud/datacenter IP (shared box); no proxies or rotation"}

def tos_blocked_record(site, t):
    """Matt's rule (2026-10-29): terms ban automation -> no crawl at all; record the finding with quote + URL."""
    return {"d": site["d"], "cat": site.get("cat", []), "v": "0.3-draft", "ts": now(), "ua": UA, "status": "blocked-tos",
            "ar": [{"c": "tos", "at": "tos", "ev": t["url"], "n": t["q"][:200]}], "fetch": {"tos": "bans-automation"},
            "tos": "bans-automation", "tos_q": t["q"], "tos_q_lead": t.get("q_lead"), "tos_url": t["url"], "ag": None, "co": None, "pay": [], "pay_no": [],
            "pay_q": [], "pay_online": [], "pay_instore": [], "pay_unscoped": [], "pay_src": None, "evu": [t["url"]],
            "btc": None, "btc_any": None, "kyc": None, "steps": None, "guest": None, "vantage": VANTAGE}

def load_tos(path):
    m = {}
    if os.path.exists(path):
        for l in open(path):
            if l.strip(): r = json.loads(l); m[r["d"]] = r
    return m

def crawl_site(browser, site, ev_dir, tos=None):
    if tos and tos.get("tos") == "bans-automation" and tos.get("q") and tos.get("url"):
        return tos_blocked_record(site, tos)
    d = site["d"]; base = site.get("base", f"https://{'' if d.count('.')>1 else 'www.'}{d}")
    rec = {"d": d, "cat": site.get("cat", []), "v": "0.3-draft", "ts": now(), "ua": UA, "vantage": VANTAGE, "ar": [], "fetch": {},
           "pay": [], "pay_no": [], "pay_q": [], "pay_src": None, "evu": []}
    ctx = browser.new_context(user_agent=UA, locale="en-US", viewport={"width": 1280, "height": 900})
    rp, rinfo = load_robots(ctx, base)
    rec["fetch"]["robots"] = rinfo["status"]
    rs = rinfo["status"]
    if rs != 200 and not (isinstance(rs, int) and 400 <= rs < 500 and rs not in (401, 403)):
        rec["ar"].append({"c": "tarpit" if "Timeout" in str(rs) else ("403" if rs == 403 else "net"), "at": "robots",
                          "ev": base + "/robots.txt", "n": f"robots.txt -> {rs}; treated as Disallow: / (conservative), site not crawled"})
    if rinfo["ai_rules"]:
        rec["ar"].append({"c": "rb_ai", "at": "robots", "ev": base + "/robots.txt", "n": ", ".join(rinfo["ai_rules"])[:200]})
    for p in ("/cart", "/checkout"):
        if not rp.can_fetch(UA_TOKEN, base + p) and rp.can_fetch(UA_TOKEN, base + "/"):
            rec["ar"].append({"c": "rb_ck", "at": "robots", "ev": base + "/robots.txt", "n": f"Disallow {p} for our UA"}); break
    texts = []; pages = 0
    plan = [("home", base + "/")] + [("pdp", u) for u in site.get("pdp", [])] + \
           [("help", u) for u in site.get("help", [])] + [("cart", u) for u in site.get("cart", [])]
    seen = set(); discovered = False
    while plan and pages < MAX_PAGES:
        step, url = plan.pop(0)
        if url in seen: continue
        seen.add(url)
        if not rp.can_fetch(UA_TOKEN, url):
            rec["fetch"][step] = "skip:robots"; continue
        time.sleep(PACE); pages += 1
        res, text, links = visit(ctx, site, url, step, ev_dir, rec)
        fetched_at = utc_now_iso()
        rec["fetch"][step if step not in rec["fetch"] else f"{step}{pages}"] = res.get("wall") or res.get("status") or res.get("error")
        if res.get("wall"):
            if step == "home": break
            continue
        if text:
            texts.append((url, step, res.get("title", ""), text, fetched_at))
            if step == "home" and not site.get("help") and links and not discovered:
                discovered = True
                cands = [h for t, h in links if h and urlparse(h).netloc.endswith(d.split("/")[0]) and HELP_RX.search(t + " " + h)]
                for h in cands[:2]: plan.append(("help", h))
    ctx.close()
    uniq = []
    for x in rec["ar"]:
        if not any(u["c"] == x["c"] and u["at"] == x["at"] for u in uniq): uniq.append(x)
    rec["ar"] = uniq
    # extraction
    pay, pay_no, quotes = extract_payments(texts, evidence_dir=EVIDENCE_TEXT_DIR)
    rec["pay"], rec["pay_no"], rec["pay_q"] = pay, pay_no, quotes
    rec["pay_online"], rec["pay_instore"], rec["pay_unscoped"] = scope_split(quotes)
    rec["pay_src"] = "rendered-pages" if pay else None
    rec["evu"] = sorted({q["url"] for q in quotes})
    rec["kyc"] = None; rec["co"] = None; rec["steps"] = None; rec["guest"] = None; rec["tos"] = (tos or {}).get("tos")   # 'ok' or null (unknown); bans-automation never reaches here
    if tos and tos.get("url"): rec["tos_url"] = tos["url"]
    home = rec["fetch"].get("home")
    hard = {"cf","ak","px","cap!","403","429","503","tarpit","net"}
    if home in hard or (isinstance(home, str) and home.startswith("err")) or home is None or home == "skip:robots":
        rec["ag"] = 0
    else:
        other = [v for k, v in rec["fetch"].items() if k not in ("robots", "home")]
        rec["ag"] = 2 if any(v == 200 for v in other) else 1
    btcish = [p for p in pay if p in ("btc", "ln", "liq", "cashu", "fedi", "ark", "sp", "bolt12", "lnurl")]
    rec["btc_any"] = bool(btcish)
    rec["btc"] = (0 if (rec["ag"] >= 1 and not btcish and pay) else None)   # grade >=1 needs processor evidence: human/QA step
    rec["btc_conf"] = "low"
    rec["conf"] = "low" if len(quotes) < 2 else "med"
    return rec

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("sites"); ap.add_argument("--out", default="out")
    ap.add_argument("--batch", type=int, default=25); ap.add_argument("--offset", type=int, default=0)
    ap.add_argument("--force", action="store_true"); ap.add_argument("--only", default="")
    ap.add_argument("--tos", default=None, help="tos.jsonl from tos.py (default out/tos.jsonl)")
    ap.add_argument("--require-tos", action="store_true", help="refuse to crawl a site with no ToS check on file")
    a = ap.parse_args()
    sites = json.load(open(a.sites)); os.makedirs(a.out + "/evidence", exist_ok=True)
    if a.only:
        want = {x.strip() for x in a.only.split(",") if x.strip()}
        missing = want - {s["d"] for s in sites}
        if missing: sys.exit(f"--only: not in {a.sites}: {sorted(missing)}")
        sites = [s for s in sites if s["d"] in want]
    outp = a.out + "/records.jsonl"
    done = set()
    if os.path.exists(outp) and not a.force:
        done = {json.loads(l)["d"] for l in open(outp) if l.strip()}
    todo = [s for s in sites[a.offset:a.offset + a.batch] if s["d"] not in done]
    log = open(a.out + "/crawl.log", "a")
    tosmap = load_tos(a.tos or os.path.join(a.out, "tos.jsonl"))
    if a.require_tos:
        miss = [s["d"] for s in todo if s["d"] not in tosmap]
        if miss: sys.exit(f"--require-tos: no tos.jsonl entry for {miss}; run tos.py first")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)   # no stealth args, no fingerprint changes
        for s in todo:
            t0 = time.time()
            try: rec = crawl_site(browser, s, a.out + "/evidence", tosmap.get(s["d"]))
            except Exception as e:
                rec = {"d": s["d"], "v": "0.2", "ts": now(), "ag": None, "err": str(e)[:200], "ar": []}
            with open(outp, "a") as f: f.write(json.dumps(redact(rec), separators=(",", ":")) + "\n")
            line = f"{s['d']}: status={rec.get('status','crawled')} ag={rec.get('ag')} ar={[x['c'] for x in rec['ar']]} pay={rec.get('pay')} fetch={rec.get('fetch')} {time.time()-t0:.0f}s"
            print(line, flush=True); log.write(line + "\n"); log.flush()
        browser.close()
    # dedupe: last record per domain wins (makes --force re-runs idempotent)
    recs = {}
    for l in open(outp):
        if l.strip(): r = json.loads(l); recs[r["d"]] = r
    with open(outp, "w") as f:
        for r in recs.values(): f.write(json.dumps(redact(r), separators=(",", ":")) + "\n")

if __name__ == "__main__": main()
