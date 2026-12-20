"""Pure parsing/merge logic for the guest checkout probe (no network)."""
import re

# (method code, regex) for payment screen text; codes match the rubric/extract.py
METHOD_RX = [
    ("card", r"\bcard number\b|\b(credit|debit) cards?\b|\bvisa\b|\bmastercard\b|\bamex\b|\bamerican express\b|\btarjeta\b|\bkreditkarte\b|\bcarte bancaire\b"),
    ("pp", r"\bpaypal\b"), ("apay", r"\bapple pay\b"), ("gpay", r"\bgoogle pay\b"), ("spay", r"\bshop pay\b"),
    ("amzpay", r"\bamazon pay\b"), ("venmo", r"\bvenmo\b"),
    ("bank", r"\b(direct )?bank transfer\b|\bwire transfer\b|\bsepa\b|\bach\b|\beft\b|\bbizum\b|\bideal\b|\binterac\b|\btransferencia\b"),
    ("cod", r"\bcash on delivery\b|\bpay on delivery\b|\bpay with cash\b"),
    ("ln", r"\blightning\b"), ("btc", r"\bbitcoin\b|\bbtc\b|\bon-?chain\b"),
    ("cashu", r"\bcashu\b|\becash\b"), ("fedi", r"\bfedimint\b"), ("liq", r"\bliquid\b"),
    ("usdt", r"\busdt\b|\btether\b"), ("usdc", r"\busdc\b"), ("eth", r"\bethereum\b"),
    ("xmr", r"\bmonero\b|\bxmr\b"), ("ltc", r"\blitecoin\b"), ("crypto", r"\bcrypto(currency|currencies)?\b"),
]
BTC_CODES = {"btc", "ln", "cashu", "fedi", "liq", "lnurl", "bolt12", "sp", "ark"}
# processor: (regex over html/urls/text, custodial?)
PROCESSORS = {
    "btcpay": (r"btcpay", False), "opennode": (r"opennode", True), "strike": (r"\bstrike\.me\b|strike checkout", True),
    "bitpay": (r"bitpay", True), "coinbase": (r"commerce\.coinbase|coinbase commerce", True),
    "nowpayments": (r"nowpayments", True), "coingate": (r"coingate", True), "zaprite": (r"zaprite", True),
    "ibexpay": (r"ibexpay|ibex ?mercado", True), "speed": (r"tryspeed|speed\.app", True), "blink": (r"blink\.sv", True),
    "lnbits": (r"lnbits", False), "stripe": (r"js\.stripe\.com|stripe", True),
}
PRIV_RX = {"ecash": r"\bcashu\b|\becash\b|\bfedimint\b", "sp": r"\bsilent payments?\b", "ark": r"\bark (protocol|payment)"}
PAY_SCREEN_RX = re.compile(r"(?i)\b(payment method|payment options|pay with|select (a )?payment|how would you like to pay|payment)\b")
CONTACT_FIELDS = re.compile(r"(?i)email|e-mail|phone")
ADDRESS_FIELDS = re.compile(r"(?i)address|postal|zip|street|city")

def find_methods(text):
    """[{c, ev}] from visible payment screen text; ev is the matching line."""
    out, seen = [], set()
    for line in (text or "").splitlines():
        s = line.strip()
        if not s or len(s) > 300: continue
        for c, rx in METHOD_RX:
            if c not in seen and re.search(rx, s, re.I):
                seen.add(c); out.append({"c": c, "ev": s[:200]})
    codes = {m["c"] for m in out}
    if codes & {"btc", "usdt", "usdc", "eth", "xmr", "ltc"}:
        out = [m for m in out if m["c"] != "crypto"]
    return out

def find_processors(blob, merchant_domain=None, hosts=()):
    """[{p, custodial, selfhosted, ev}] from html/script/iframe URLs. btcpay is self-hosted when its host is under the merchant domain."""
    out = []
    low = (blob or "").lower()
    for p, (rx, cust) in PROCESSORS.items():
        m = re.search(rx, low)
        if not m: continue
        e = {"p": p, "custodial": cust, "selfhosted": False, "ev": low[max(0, m.start()-40):m.end()+40]}
        if p in ("btcpay", "lnbits") and merchant_domain:
            e["selfhosted"] = any(h == merchant_domain or h.endswith("." + merchant_domain) for h in hosts if re.search(rx, h) or "pay" in h)
        out.append(e)
    return out

def classify_gate(field_names):
    """What personal-data form blocks progress: after_contact_form / after_address / None."""
    names = " ".join(field_names or [])
    if ADDRESS_FIELDS.search(names): return "after_address"
    if CONTACT_FIELDS.search(names): return "after_contact_form"
    return None

def btc_offered(methods, processors, step_reached):
    codes = {m["c"] for m in methods}
    if codes & BTC_CODES or any(p["p"] in ("btcpay", "opennode", "strike", "bitpay", "zaprite", "ibexpay", "speed", "blink", "lnbits") for p in processors):
        return "yes"
    if step_reached == "payment_methods": return "no"
    return "unknown"

def privacy_hints(methods, processors, text, guest_reached):
    h = set()
    if guest_reached: h.add("noacct")
    if any(p["selfhosted"] for p in processors): h.add("selfhosted")
    codes = {m["c"] for m in methods}
    if codes & {"cashu", "fedi"}: h.add("ecash")
    for k, rx in PRIV_RX.items():
        if re.search(rx, text or "", re.I): h.add(k)
    return sorted(h)

def grade(probe):
    """Bitcoin grade 0-4 from one probe result, or None when inconclusive (rubric grades)."""
    if probe.get("btc_offered") == "no": return 0
    if probe.get("btc_offered") != "yes": return None
    priv = set(probe.get("privacy") or [])
    procs = probe.get("processors") or []
    if "noacct" in priv and "selfhosted" in priv:
        return 4 if priv & {"ecash", "sp", "ark"} else 3
    if "noacct" in priv and any(p["custodial"] for p in procs if p["p"] != "stripe"):
        return 2
    return None   # bitcoin seen but custody/account unverified: leave for hand grading

REACHED_PREPAY = {"cart", "checkout", "after_contact", "after_address", "payment_methods"}
REACHED_CHECKOUT = {"checkout", "after_contact", "after_address", "payment_methods"}
def _evidence_url(probe):
    found = None
    for step in (probe or {}).get("path") or []:
        if not isinstance(step, (list, tuple)): continue
        for item in step:
            if isinstance(item, str) and item.startswith("http"): found = item
    return found
def _landed_ship(blob):
    if not isinstance(blob, dict): return None
    ship = blob.get("ship")
    return ship if isinstance(ship, dict) else None
def derive_ship_pre_pay(probe):
    """Tri-state ship.pre_pay from a probe. (True, ev) only for a concrete amount or free shipping before payment;
    (False, ev) only when checkout was reached and shipping was explicitly deferred; (None, None) otherwise. Never guesses."""
    probe = probe or {}
    step = probe.get("step_reached")
    if step not in REACHED_PREPAY: return None, None
    concrete = deferred = None
    for key in ("landed_checkout", "landed_final", "landed_cart"):
        ship = _landed_ship(probe.get(key))
        if not ship: continue
        if ship.get("amount") is True and concrete is None:
            concrete = (key, ship)
        elif ship.get("calculated_later") is True and ship.get("amount") is not True and deferred is None:
            deferred = (key, ship)
    if concrete:
        _key, ship = concrete
        return True, {"q": ship.get("q"), "url": _evidence_url(probe), "method": "checkout-probe", "checked_at": probe.get("ts")}
    if deferred and step in REACHED_CHECKOUT:
        _key, ship = deferred
        return False, {"q": ship.get("q"), "url": _evidence_url(probe), "method": "checkout-probe", "checked_at": probe.get("ts")}
    return None, None
def _num(v):
    if isinstance(v, dict): v = v.get("value") if v.get("value") is not None else v.get("price")
    if isinstance(v, dict): v = v.get("value")
    try: return float(v) if v not in (None, "") else None
    except (TypeError, ValueError): return None
def apply_ship_facts(record, probe):
    """Fill ship.pre_pay / free_min_usd / flat_usd from a probe without overwriting hand-curated values."""
    r = record
    sh = dict(r.get("ship") or {})
    wrote = False
    pre, ev = derive_ship_pre_pay(probe)
    if pre is not None and sh.get("pre_pay") is None:
        sh["pre_pay"] = pre
        sh["pre_pay_ev"] = ev
        wrote = True
    pol = probe.get("ship_home_policy") if isinstance(probe.get("ship_home_policy"), dict) else {}
    if sh.get("free_min_usd") is None and pol.get("free_min_usd") is not None:
        sh["free_min_usd"] = pol["free_min_usd"]
        if not sh.get("free_min_ev"):
            sh["free_min_ev"] = {"q": pol.get("q"), "url": pol.get("url") or pol.get("src"), "method": pol.get("method"), "checked_at": probe.get("ts")}
        wrote = True
    if sh.get("flat_usd") is None or sh.get("free_min_usd") is None:
        for ld in probe.get("ship_ld") or []:
            if not isinstance(ld, dict): continue
            cur = ld.get("cur") or "USD"
            cur = cur.upper() if isinstance(cur, str) else "USD"
            if cur not in ("USD", ""): continue
            if sh.get("flat_usd") is None:
                rate = _num(ld.get("rate"))
                if rate is not None and rate > 0:
                    sh["flat_usd"] = rate
                    if not sh.get("flat_ev"):
                        sh["flat_ev"] = {"q": ld.get("q") or f"shippingRate {rate}", "url": ld.get("src"), "method": ld.get("method") or "jsonld-shippingDetails", "checked_at": probe.get("ts")}
                    wrote = True
            if sh.get("free_min_usd") is None:
                ft = _num(ld.get("free_threshold"))
                if ft is not None:
                    sh["free_min_usd"] = ft
                    if not sh.get("free_min_ev"):
                        sh["free_min_ev"] = {"q": str(ld.get("free_threshold")), "url": ld.get("src"), "method": ld.get("method") or "jsonld-shippingDetails", "checked_at": probe.get("ts")}
                    wrote = True
            if sh.get("flat_usd") is not None and sh.get("free_min_usd") is not None: break
    if wrote: r["ship"] = sh
    return r
def phone_required(probe):
    """True when the guest checkout form required a phone number before payment; False when the probe got past the
    contact step without one; None when the probe never reached a checkout form (inconclusive)."""
    if (probe or {}).get("pm_visible") == "after_phone": return True
    if (probe or {}).get("step_reached") in ("payment_methods", "after_contact", "after_address"): return False
    return None

def merge(record, probe, today=None, anomaly_sink=None):
    """Return a new record updated from a probe result; only conclusive probes change btc. A hand grade is kept before its
    btc_grade_hand_review_by (hand_at + 90 days) and a disagreeing probe is recorded in btc_grade_conflict; on/after
    review_by the probe overwrites it (up or down). today is injectable for tests."""
    import btc_grade
    r = dict(record)
    if not probe or probe.get("d") != r.get("d"): return r
    g = grade(probe)
    if probe.get("btc_offered") == "yes": r["btc_any"] = True
    if r.get("btc_src") == "hand":
        n_anom = len(r.get("btc_grade_anomalies") or [])
        undated = btc_grade.mark_first_seen(r, today, anomaly_sink)
        fresh = len(r.get("btc_grade_anomalies") or []) > n_anom
        r["btc_grade_hand_review_by"] = btc_grade.hand_review_by(r, today)
    if r.get("btc_src") == "hand" and r.get("btc") is not None and btc_grade.hand_protected(r, today):
        url = (probe.get("path") or [[None, None]])[-1][-1]
        btc_grade.note_conflict(r, g, btc_grade.grade_basis(r, probe), url, today, undated, fresh)
    elif g is not None:   # only a concrete grade overwrites; None never erases a hand grade
        if r.get("btc_src") == "hand":
            for k in ("btc_grade_conflict", "btc_grade_basis", "btc_grade_needs_review"): r.pop(k, None)
        r["btc"] = g; r["btc_src"] = "checkout-probe"
    priv = sorted(set(r.get("btc_priv") or []) | ({"noacct", "selfhosted", "ecash", "sp", "ark"} & set(probe.get("privacy") or [])
                  if probe.get("btc_offered") == "yes" else set()))
    if priv: r["btc_priv"] = priv
    seen = [m["c"] for m in probe.get("methods") or []]
    if probe.get("step_reached") == "payment_methods" and seen:
        r["pay_checkout"] = seen
    r["checkout_probe"] = {k: probe.get(k) for k in ("step_reached", "pm_visible", "btc_offered", "ts", "shot")}
    cart_methods = probe.get("cart_methods")
    if cart_methods:
        r["checkout_probe"]["cart_methods"] = cart_methods
    pr = phone_required(probe)
    if pr is not None: r["checkout_probe"]["phone_required"] = pr
    apply_ship_facts(r, probe)
    return r

CAND_CODES = {"btc", "ln", "cashu", "fedi", "liq", "crypto", "usdt", "usdc", "eth", "xmr", "ltc", "lnurl", "bolt12", "sp", "ark"}
def is_candidate(record, btc_native=()):
    if record.get("d") in btc_native: return True
    if record.get("btc_any"): return True
    codes = set(record.get("pay") or []) | set(record.get("pay_unscoped") or []) | set(record.get("pay_online") or [])
    codes |= {q.get("c") for q in record.get("pay_q") or []}
    return bool(codes & CAND_CODES)
