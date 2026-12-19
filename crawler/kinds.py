"""Single source of truth for NIP-XX kind numbers and tag vocabulary. Kinds are provisional; Matt accepted these
numbers on 2026-12-02. Matches site/worker/src/nostr-kinds.ts."""
KIND_SITE = 31420      # addressable site record, d = canonical domain
KIND_NEED = 420
KIND_FULFILL = 421
KIND_ACCEPT = 422
KIND_SUGGEST = 1420    # regular event: community store suggestion (one note per suggestion)
KIND_CLAIM = 1423      # regular event: domain-claim signature (the key in the published proof line signs it)
KIND_STALL = 30420     # addressable person-posted stall card (served on /local); not published, no route in this GO
KIND_OFFER = 30421     # addressable person-posted stall offer on the signer's own 30420 stall card (single purpose only)
KIND_ENDPOINT_BINDING = 30422  # addressable store endpoint binding (M2 provisional)
KIND_MERCHANT_OFFERS = 30423   # addressable domain-hosted merchant offers manifest (klickymart-offers/1)
KIND_SCOUT_NEED = 30425       # addressable freshness scout-need (d = domain). Not kind 420.
KIND_SCOUT_FULFILLMENT = 1426 # regular scout fulfillment linking a 31420 to a 30425. Not kind 421.
NS = "klickymart"      # Canonical NIP-32 label namespace (locked 2026-12-07)
LEGACY_NS = ("nip-xx",)  # Historical placeholder namespace accepted on read during Phase 2 migration
LICENSE = "CC0-1.0"
TOP_CATEGORY = "shopping"
TOS_VALUES = {"ok", "bans-automation", "unknown"}
STATUS_VALUES = {"crawled", "blocked-tos", "agents-not-welcome", "error"}
# anw types: affirmative refusals (status agents-not-welcome) vs failures (status error)
ANW_REFUSAL = {"robots-disallow", "robots-403", "robots-429", "robots-block-page", "http-403", "http-429", "http-503", "block-page"}
ANW_FAILURE = {"robots-unreachable", "home-unreachable"}
ERR_CAUSES = {"dns", "timeout", "tls", "connect", "5xx", "4xx", "redirect-loop", "decode", "unknown"}
BTC_PRIV = {"noacct", "selfhosted", "ecash", "sp", "ark", "nokyc"}

# internal record code -> readable tag value (records keep short codes; tags emit these)
PAY_TAG = {
    "card": "card", "apay": "apple-pay", "gpay": "google-pay", "spay": "shop-pay",
    "pp": "paypal", "venmo": "venmo", "cashapp": "cashapp", "zelle": "zelle",
    "ach": "ach", "check": "check", "cod": "cod", "gift": "gift-card", "ebt": "ebt", "hsa": "hsa-fsa",
    "bnpl": "bnpl",
    "btc": "btc-onchain", "ln": "lightning", "lnurl": "lnurl", "bolt12": "bolt12",
    "sp": "silent-payments", "ark": "ark", "cashu": "cashu", "fedi": "fedimint", "liq": "liquid",
    "usdc": "usdc", "usdt": "usdt", "eth": "ethereum", "xmr": "monero", "ltc": "litecoin",
    "crypto": "crypto",
}

def pay_tag(code):
    """Readable tag value for an internal payment code. bnpl:<x> keeps its suffix; unknown -> other:<code>."""
    if code in PAY_TAG: return PAY_TAG[code]
    if code.startswith("bnpl:"): return code
    if code.startswith("oth:"): return "other:" + code[4:]
    return "other:" + code
