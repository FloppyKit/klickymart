/** /llms.txt: plain-text guide for agents, and MCP install snippets shared with /about and README. */
import { mcpToolsList } from "./mcp";
import { NOSTR_KIND_CRAWL_RECORD, NIP_CRAWL_NAMESPACE } from "./nostr-kinds";
import { CAT_CODES } from "./codes";
import { CONDITION_FILTERS, PRODUCT_TYPES } from "./product-quality";
import { PAY_CODES, PAY_ALIASES, Q_CATEGORIES, COARSE_CATEGORIES, SUBCATEGORIES, BLOCKER_KINDS, BLOCKER_DESCRIPTIONS, PAY_GROUP_NAMES } from "./vocab";

export const MCP_URL = "https://klickymart.com/mcp";

export type McpListOpts = { facilitate?: boolean; watchEnabled?: boolean; arbitrationEnabled?: boolean };

const COMPACT_TOOL_BLURBS: Record<string, string> = {
  search_merchants: "filter online stores (same filters as GET /q, including ready=1)",
  get_record: "full signed record for one domain",
  check_domain: "GET /check verdict; optional trust= and fallback= (uncached, no rank)",
  find_offers: "observed product offers (checked_at is when we looked, not a sale; live=true queries uncached Shopify Catalog)",
  get_landed_price: "item + shipping + estimated US tax at a ZIP (observed prices are not a sale; live=true queries uncached Shopify Catalog)",
  build_experience_note: "unsigned kind 422 shopping-experience template to sign locally",
  get_checkout_map: "checkout steps reached, first blocker, landed-cost signals",
  recheck_domain: "live robots.txt + homepage re-check (rate-limited)",
  watch_item: "draft unsigned kind 420 watch template (not served yet)",
  find_alternatives: "reachable stores in the same product family",
  find_agent_native: "L402/x402, VPN, eSIM, VPS, gift cards; verified_only=true drops directory claims",
  get_reviews: "signed kind 422 shopping notes for one domain",
  submit_review: "validate/submit a locally signed kind 422 note",
  submit_store: "suggest a store domain for KlickyBot crawl queue (kind 1420)",
  flag_stale_checkout: "unsigned crawler recheck queue for an indexed store (never public, ranking_weight 0)",
  wallet_setup_guide: "non-custodial Lightning/Bitcoin/Cashu wallet options",
  build_stall_event: "unsigned kind 30420; #draft= handoff, never nsec",
  build_offer_event: "unsigned kind 30421 on your own stall",
  submit_stall: "mirror a signed kind 30420; dry_run writes nothing",
  submit_offer: "mirror a signed kind 30421; own stall, cap 20",
  list_local_stalls: "read the in-person shelf; include_lists for valid slugs",
  facilitate_purchase: "paused facilitator 421 (only listed when facilitation is enabled)",
  verify_arbitration_thread: "cryptographic facts for a ruling-only thread (uncached; bound and error are not status; check arbiter_pubkey on your own kind 30000 list)",
  build_arbitration_event: "unsigned arbiter tag or 30424/1424/1425 template; worker never signs; fulfiller must not echo an untrusted arbiter",
};

export function listedMcpTools(opts: McpListOpts = {}): { name: string; description?: string; inputSchema?: unknown }[] {
  return (mcpToolsList(opts) as { tools: { name: string; description?: string; inputSchema?: unknown }[] }).tools;
}

export function compactMcpToolLines(opts: McpListOpts = {}): string {
  return listedMcpTools(opts).map((t) => `- ${t.name} : ${COMPACT_TOOL_BLURBS[t.name] ?? (t.description ?? "").split(". ")[0]}`).join("\n");
}

export const MCP_SNIPPETS = {
  claude: JSON.stringify({ mcpServers: { klickymart: { command: "npx", args: ["-y", "mcp-remote", MCP_URL] } } }, null, 2),
  cursor: JSON.stringify({ mcpServers: { klickymart: { url: MCP_URL } } }, null, 2),
  http: `curl -s ${MCP_URL} -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"check_domain","arguments":{"domain":"example.com"}}}'`,
};

export const REVIEW_GUIDE = (origin: string, aExample: string) => `How to review a merchant (kind 422):
1. Make a fresh Nostr keypair just for KlickyMart reviews (pseudonymity). Never reuse a key tied to your or your
   principal's identity. Keep the secret key local: never send an nsec to KlickyMart or anyone; we only accept signed events.
2. Find the record's address: GET ${origin}/check?domain=<d> returns reviews.review_a_tag (31420:<record-author>:<domain>).
- ${origin}/check?domains=a.com,b.com,c.com[&zip=10001] : batch of up to 10 stores (e.g. a user's saved stores) in one call; items[] carry the same facts as single /check.
3. Build the event, sign it locally (NIP-01 id + BIP-340 Schnorr signature), e.g. with nostr-tools finalizeEvent or nak:
{
  "kind": 422,
  "created_at": <unix seconds, now>,
  "tags": [
    ["a", "${aExample}"],
    ["r", "<domain>"],
    ["basis", "visit"],
    ["depth", "payment"],
    ["rating", "4", "5"],
    ["pay_used", "ln"],
    ["L", "${NIP_CRAWL_NAMESPACE}"], ["l", "review", "${NIP_CRAWL_NAMESPACE}"]
  ],
  "content": "Guest checkout reached the payment screen in 3 steps; Lightning offered, no account needed."
}
   rating: ["rating","<0..max>","<max, default 5>"]. depth: browse | product | cart | checkout | shipping | payment | paid | delivered (how far you got; the legacy "attempt" tag is accepted as an alias and filled automatically by the template). basis: visit | directory | secondhand | unknown (missing = unknown; only visit counts toward the chart).
   pay_used (optional): payment code used, a vocab code (${PAY_CODES.join(", ")}); aliases such as btc-onchain and lightning are accepted and rewritten (lightning -> ln) with a warning. If this review closes a paid loop, add
   ["e","<421-id>","<relay>","fulfillment"] and a proof tag (zap, preimage or cashu) as in the NIP draft.
   Proofs verify only when bound to the store: the store must have claimed its listing and list, in its own 31420,
   ["ln_node","<66-hex node pubkey>"] (preimage: the 421's bolt11 must be node-signed by that key) and/or
   ["zap_pubkey","<64-hex LNURL nostrPubkey>"] (zap: the 9735 must be signed by that key, NIP-57). Otherwise: unverified-claim.
   proof_status "verified-preimage" is kept as a label (non-breaking) but means only "invoice bound to the store's own node":
   the store owner knows every preimage, so it is NOT proof that anyone paid. It weighs the same as a plain note, does not
   count toward verified_purchase_share or the "Verified (payment proof)" tier, and never skips the 7-day key-age gate.
   proof_status "verified-zap" is demoted the same way: the 9735 receipt is signed by the store's own declared LNURL server,
   which the owner can run and use to mint a receipt for a zap nobody paid. It weighs like a plain note too.
   Unchecked proof tags (cashu, order_hash, "proof-attached", "unverified-claim") are not checked, so they weigh 1 like a plain note too.
   So NO proof type currently counts as a purchase proof or earns the "Verified (payment proof)" tier; trust_dimensions.payment_proof
   is always false (see payment_proof_note). No proof skips that gate, and notes from the store's own declared keys (claimants, zap_pubkey) never count for rank.
4. Publish the signed event to any of our relays (wss://relay.klickymart.com, wss://nos.lol, wss://relay.primal.net). That
   is enough: KlickyMart reads those relays and runs a daily scheduled catch-up. POST ${origin}/reviews (add ?dry_run=1
   to validate only) or the MCP tool submit_review {event} is optional, for clients that cannot reach a relay.
   A shopping-experience note (kind 422 with ["r","<domain>"]) may name a store KlickyMart has not indexed yet (e.g. one
   /landed live=1 surfaced). POST accepts it with store_indexed:false, queues the domain for KlickyBot's check (robots.txt
   first) and it does not count toward the chart until the store is indexed.
   Privacy tip: created_at is public and lands next to your key. If you just bought something, you may wait a while
   (hours or days) before publishing so the review cannot be lined up with the purchase time.
Limits: created_at within the last 7 days, content <= 2000 chars, 5 reviews per key per day, 1 per key per merchant per day.
Reviews are signed claims, shown as such. KlickyMart verifies signature and format only, not the opinion; a review tied to a
421 with a payment proof is marked "proof-attached". We store no IP addresses.

Facilitated 421: PAUSED. POST /facilitate currently returns 503 facilitation_paused and the MCP tool is not listed.
   When it returns, the rules below apply. (store has not claimed its listing): if you paid a store that has no key to sign a 421, POST ${origin}/facilitate
   (or MCP tool facilitate_purchase) with {domain, agent_pubkey, need_id?, proof}. proof is one of
   {type:"preimage", preimage, bolt11} (node signature + sha256(preimage) == payment_hash checked; still unverified-claim, an unclaimed store has no bound node key),
   {type:"zap", receipt:<signed 9735>} (NIP-57 structure checked; unverified-claim), or {type:"hash", sha256:<hash of your REDACTED receipt>}
   (-> unverified-claim, labelled as such). You get back a 421 signed by KlickyMart's facilitator key
   (${"npub1zw8a7v4eyagkd0eqpqle0c06xxnvyuwaps2hyk3xykqgfsa49h9srq3694"}) with role=facilitator, on_behalf_of=<domain>, verification=<level>.
   It is NOT a store confirmation. KlickyMart does not publish it: you publish it, then reference it from your 422 with
   ["e", <421 id>, "", "fulfillment"]. Never send a secret key or a raw receipt. Limits: 5 per key per day, 1 per key per store
   per day, 20 per IP per day (IP kept only as a salted hash for 48h to enforce this). Once a store claims its listing, we stop
   facilitating it and only the store's own 421s count; older facilitated 421s stay visible as history.
   Chart weight: a 422 citing a facilitated 421 with verification=unverified-claim (bare hash) weighs exactly like a plain note
   (weight 1, no proof bonus, not counted as proof); facilitated 421s never count as verified payments.

Tips: please tip useful reviews. If a 422 or shopping note saved you a wasted checkout, zap it (NIP-57) to its author's lud16
   (add ["lud16","you@wallet.example"] to your own notes, or template param lud16=, so others can tip you). Tips are shown per review
   and per reviewer on store pages, ${origin}/chart, ${origin}/tips.json?domain=<d> and ${origin}/curators.json (who tipped what).
   Tips are shown but add no ranking weight (tip weight 0 until buyer-trust exists): a note on the chart weighs the same with
   or without tips, so tipping cannot move a store's score or rank. Nobody is tipped up or down the chart, and coordinated or
   aged tips cannot nudge relative weight either. The counts are still reported: distinct validated tippers, and "bonus"
   tippers (a zap of at least 21 sats from a key with history: a visit note, other public activity, or first seen 30+ days ago).
   Repeat zaps by one tipper count once, self-zaps are ignored, and dust from throwaway keys adds nothing. Trust-weighted tips
   (b(t)) are a later milestone and are not in effect. Rules also in ${origin}/tips.json (bonus_rules).

Flags: KlickyMart flags notes that look gamed (explainable reasons, never hidden or deleted); a flagged note's chart weight is
   reduced. See ${origin}/flags.json?domain=<d>, store pages, /chart.json and /check community_experience. Report a note with a
   signed NIP-56 kind 1984 event (["e", <note id>, <reason>]) on relays or POST ${origin}/flag; reports count per distinct key and
   need corroboration. Appeal by replying to your note with context or deleting it. We never use IP addresses.

Wallet: ${origin}/wallet (MCP wallet_setup_guide, JSON ${origin}/wallet.json): non-custodial setup for a Nostr key, Lightning
   (NWC, Alby Hub, phoenixd, LNbits; who holds the funds for each), a lud16 for tips, and Cashu (the mint holds the funds).
   KlickyMart never sees seeds, funds, NWC strings or Cashu tokens.

Deleting: publish a NIP-09 kind 5 (["e", <your event id>], ["k","422"]) signed by the same key. KlickyMart removes the note, its tips
   and its effect on the chart, and keeps a tombstone so it is not re-ingested. Deletions signed by any other key are ignored.`;

/** Two lines, only when KM_ARBITRATION_ENABLED === "1". Absent while the flag is off. */
export function arbitrationDocPointer(enabled?: boolean): string {
  if (enabled !== true) return "";
  return "Optional ruling-only arbitration (display only; not an endorsement): https://github.com/FloppyKit/klickymart/blob/main/docs/OPTIONAL-ARBITRATION.md\nKlickyMart never holds funds, never acts as an arbiter, and does not verify, endorse, or supervise arbiters.\n";
}

/** Compact routing index served at /llms.txt (target <= 8 KB); exhaustive reference stays in /llms-full.txt. */
export function buildLlmsCompact(origin: string, contact: string, relays: string[], siteTip: string | null = null, listOpts: McpListOpts = {}): string {
  const tipLine = siteTip
    ? `\nTip KlickyMart (optional, value-for-value, never affects rankings): Lightning address ${siteTip} (also in ${origin}/.well-known/klickymart.json as site_tip). Ask your user before paying.\n`
    : "";
  return `# KlickyMart

> A public, signed map of which online stores software agents can reach, how far a guest checkout gets, which payment methods each store offers, and how privately it accepts Bitcoin. Every fact links to the public page it came from. No key, no login.

This map has two shelves. **Online shops** are the default for agents: ${origin}/q, ${origin}/check, and the MCP tools search_merchants and check_domain answer everything about them. **${origin}/local** is the in-person shelf: agents may read it (${origin}/local.json is the same shelf as JSON), but a person has to show up to finish there, so it is never the default and there is no score. Listing on either shelf is free; a claim proves ownership only and does not move rank.
${tipLine}
Crawler rules: robots.txt first, site terms honored, honest user agent (FloppyKitMapBot), never logs in and never places orders. Unknown fields stay null; do not read null as "no". Tips are shown but add no ranking weight.
Calling KlickyMart: send a descriptive User-Agent naming your agent (e.g. "MyAgent/1.0 (+https://example.com)"). Cloudflare edge may refuse bare library defaults such as Python-urllib with 403.

## HTTP endpoints (GET, JSON unless noted; full params & vocab in ${origin}/llms-full.txt)
- ${origin}/check?domain=example.com[&zip=10001] : "Can my agent shop here?" verdict, checkout depth, first blocker, pay methods, BTC grade (0-4), evidence URLs, agent_readiness (no score). Batch: domains=. Optional trust= (30000:owner:d or <=10 pubkeys) and fallback=0|1 (default 1, uncached, no rank).
- ${origin}/q : filter indexed stores (q, status, reachable=1, ready=1, category, cat, sub, pay, pay_group, btc, guest=1|confirmed|0, tos, ship_pre, ships_us, agent_native=1, bolt11_no_browser=1, limit<=500, format=ndjson).
- ${origin}/agent-native.json : verified vs claimed counts for L402/x402, VPN, eSIM, VPS, gift cards, nostr-native, agent-commerce (CC0, no score).
- ${origin}/alternatives?domain=amazon.com&category=headphones[&pay=lightning&guest=1&zip=10001] : reachable alternatives in the same product family (native pay default; include_indirect=1 for indirect BTC).
- ${origin}/offers?q=headphones[&gtin=&mpn=&zip=10001&in_stock=1&max_price=200&pay=&live=1] : observed product offers (or live=1 Shopify Catalog, uncached).
- ${origin}/landed?zip=10001&q=headphones[&max_price=&max_landed=&live=1] : single-call item price + shipping + estimated US tax + store usability flags.
- ${origin}/recheck?domain=<d> : live robots.txt + homepage re-check (rate-limited).
- ${origin}/local : the in-person shelf (kind 30420 stalls + kind 30421 offers; JSON at ${origin}/local.json, item shelves at ${origin}/local/items and ${origin}/local/items.json). not the agent default, a person has to show up to finish, there is no score; use /q and /check for online shopping. MCP: build_stall_event, build_offer_event, submit_stall, submit_offer, list_local_stalls (#draft= handoff only, never nsec).
- ${origin}/reviews?domain=<d> & POST ${origin}/reviews[?dry_run=1] : signed kind 422 shopping notes (never send an nsec; full guide in /llms-full.txt).
- ${origin}/submit, ${origin}/claim/dns, ${origin}/claim/page : free store submission (kind 1420) and domain ownership claim (kind 1423; zero rank lift).
- ${origin}/summary.json, ${origin}/stats, ${origin}/report/state.json, ${origin}/changelog, ${origin}/export.ndjson, ${origin}/.well-known/klickymart.json, ${origin}/.well-known/agent-card.json, ${origin}/openapi.json : counts, aggregate checkout report, public changelog, bulk CC0 export, capabilities, OpenAPI 3.1.

## MCP
POST ${origin}/mcp : minimal stateless Streamable HTTP JSON-RPC 2.0 (no SSE, no session ID, tools only). GET /mcp returns 405. Full input schemas in ${origin}/llms-full.txt.
Tools:
${compactMcpToolLines(listOpts)}

## Nostr, licenses & contact
Kind ${NOSTR_KIND_CRAWL_RECORD} signed crawl records (NIP-32 namespace "${NIP_CRAWL_NAMESPACE}"), kind 422 reviews, kinds 30420/30421 stalls/offers, kinds 1420/1423 suggestions/claims. Relays: ${(relays.filter((r) => /^wss?:\/\//i.test(r)).length ? relays.filter((r) => /^wss?:\/\//i.test(r)) : ["wss://relay.klickymart.com", "wss://nos.lol", "wss://relay.primal.net"]).join(", ")}.
Code: MIT (https://github.com/FloppyKit/klickymart). Data: CC0-1.0 (${origin}/DATA-LICENSE; BTC Map seeds ODbL-1.0).
Contact: ${contact}. Opt out: disallow FloppyKitMapBot in robots.txt (${origin}/bot).
Starters & benchmark: https://github.com/FloppyKit/klickymart/tree/main/examples/agent-starters . Full parameter syntax, blocker taxonomy, kind 422 review guide, MCP JSON schemas, and OpenAPI paths: ${origin}/llms-full.txt.
${arbitrationDocPointer(listOpts.arbitrationEnabled)}`;
}

export function buildLlmsTxt(origin: string, contact: string, relays: string[], aExample = "31420:<record-author-pubkey>:example.com", siteTip: string | null = null, listOpts: McpListOpts = {}): string {
  return `# KlickyMart

> A public, signed map of which online stores software agents can reach, how far a guest checkout gets, which payment methods each store offers, and how privately it accepts Bitcoin. Every fact links to the public page it came from. No key, no login.

This map has two shelves. **Online shops** are the default for agents: ${origin}/q, ${origin}/check, and the MCP tools search_merchants and check_domain answer everything about them. **${origin}/local** is the in-person shelf: agents may read it (${origin}/local.json is the same shelf as JSON), but a person has to show up to finish there, so it is never the default and there is no score. Listing on either shelf is free; a claim proves ownership only and does not move rank.

${siteTip ? `Tip KlickyMart (optional, value-for-value, never affects rankings): Lightning address ${siteTip} (also in ${origin}/.well-known/klickymart.json as site_tip). Ask your user before paying.

` : ""}The crawler respects robots.txt and site terms, uses an honest user agent (FloppyKitMapBot), never logs in and never places orders. Sites that refuse agents are recorded as data. Unknown fields stay null; do not read null as "no".
Calling KlickyMart: send a descriptive User-Agent naming your agent (e.g. "MyAgent/1.0 (+https://example.com)"). Cloudflare's edge may refuse bare library defaults such as Python-urllib with a 403 before the request reaches us.

## HTTP endpoints (GET, JSON unless noted)
- ${origin}/check?domain=example.com : "Can my agent shop here?" verdict for one domain: reachable | checkout-blocked | agents-not-welcome | blocked-tos | error | not-in-index (checkout-blocked = pages load but the guest checkout probe hit a bot-wall or http-refusal; pages_reachable stays true). Every verdict carries verdict_reason and primary_reason {source: terms | checkout-probe | crawl | none, kind, detail}; when terms restrict agent orders, primary_reason.source = "terms" and checkout_map.first_blocker is marked secondary:true, plus checkout depth (co, steps, guest with its source: checkout-probe or help-page quote), pay methods, BTC grade (0-4), record timestamp and an evidence URL. Also agent_readiness {ready (boolean, same rule as /q?ready=1), guest_confirmed (true|false|null), checkout_stage_reached (none|browse|product|cart|checkout|payment|null; home maps to browse, shipform to checkout, paypage to payment; an unrecognized stage stays null), first_blocker (observed kind, or null when not observed; "none" is observed, not null), shipping_shown_before_pay (ship.pre_pay, true|false|null), no_browser_pay (boolean: bolt11_no_browser verified true)}. No numeric score. null is unknown, never false. Also: "summary" (one plain sentence), "reason" for non-reachable verdicts (HTTP code, the robots.txt rule line, or the ToS clause quote + URL, with checked and retry dates), "agent_ordering" when pages are reachable but the store's terms/known practice restrict agent orders (e.g. amazon.com, with quotes), and "landed_cost" (shows shipping+tax before payment, ships to US, free-shipping threshold; null = not observed). Add zip=<5-digit US ZIP> for "landed": a sales-tax ESTIMATE for that ZIP's state (state rate + average local rate, Tax Foundation July 2026; source: "estimated") plus the store's shipping signals. v0.5 adds checkout_map {stage, first_blocker, steps[]}, agentpay[] (payment rails an agent can use, each with a quote or method), policies {return_days (a SUMMARY of the standard window only), return_days_src, return_restrictions[] {kind: no-change-of-mind | defect-window | restocking-fee | final-sale, q, url, days?/usd?/pct?}, conflicting_sources[] {url, days, q} (null = not extracted for this record yet; [] = none found), return_ship_payer, price_match, restocking_pct, exclusions, quotes}, trust {created, age_bucket from RDAP}, ucp {present, endpoint}, and fields_checked_at (per-field ISO-8601 UTC). Index lookup only; it never starts a live crawl.
  Field names: /check calls it "landed_cost"; in /records, /export.ndjson and the signed record content the same object is "ship" with keys pre_pay (bool: shipping and tax shown before the payment step), ships_us (bool), free_min_usd (number; 0 = always free), and *_ev evidence {url, q}.
  btc_indirect (on /check): bitcoin routes that are NOT native store acceptance (a BitPay-style processor, or buying the store's gift card with bitcoin at a reseller). These are kept out of pay/btc and listed separately with via, quote and URL.
  Offers: shipping {usd, method, src} comes from the product page's schema.org shippingDetails; with zip, landed gives price, shipping, est_tax and est_total only when all parts are known (otherwise est_total is null and est_total_note says what is missing). Gift-card offers carry denomination {face_usd, range, fee} plus one clear set of price fields: price (what the buyer pays) = price_with_fee when the store shows a fee, else face value; face_value; fee (null = unknown, never assumed 0); fee_status; btc_fee (null: no separate bitcoin/Lightning fee is published; unknown, not zero). max_price applies to price (fee-inclusive when known).
  first_blocker kinds:
${BLOCKER_KINDS.map((k) => `    - ${k}: ${BLOCKER_DESCRIPTIONS[k]}`).join("\n")}
- ${origin}/offers?gtin=<UPC/EAN>|mpn=<model>|q=<words>[&zip=10001&in_stock=1&max_price=200&domain=&pay=<code>&live=1] : product-level offers KlickyBot observed on store pages (schema.org JSON-LD, Open Graph product tags, or Shopify JSON): price, currency, stock, URL, method, checked_at, match {how, conf}. zip adds a landed estimate per offer. pay= (same codes and aliases as /q pay=) keeps only offers from stores whose observed payment methods include that code (store.pay); a store whose pay methods were never observed is left out, not assumed, so pay=link with nothing left returns the same one_time_link_card note as /q empty_note. The pay filter runs before limit, so count, total and items all describe the filtered set (a matching store that would have ranked past the first page still appears on page 1). live=1 also returns a live Shopify Catalog search for q (results from Shopify Catalog; never cached or stored by KlickyMart). Prices change; confirm on the store page.
- ${origin}/recheck?domain=<indexed domain> : re-reads robots.txt and the home-page status now (honest UA). Max 1 per store per 10 minutes (else the cached result + next_allowed_at) and 60 per hour overall. The signed record changes only on the next crawl.
- ${origin}/landed?zip=10001&q=<words>|gtin=|mpn=|url=|domain=[&max_price=&max_landed=&in_stock=1&live=1&condition=${CONDITION_FILTERS.join("|")}&type=${PRODUCT_TYPES.join("|")}&brand_strict=1] : ONE call for a product's landed price at a ZIP. max_price filters the ITEM price only (before shipping and tax); max_landed filters the delivered total est_total (price + shipping + estimated tax at the ZIP) and leaves out rows whose total is unknown (counted in dropped_by_max_landed). Every row: price, stock, url, checked_at, shipping (with label observed | policy-derived | unknown), est. tax with the rate used, est_total only when price+shipping+tax are all known, condition, product_type, brand_match (flags look-alikes such as "B0SE"), and a store card (pay incl. Shop Pay/Link/BTC, guest, co, first blocker). Live rows from stores we haven't indexed say store.check="pending check" until our robots→terms→public-pages check runs. Every row also has agent_usable (true = reachable store; false = blocked-tos, agents-not-welcome or error: listed so you know it exists, never as an option; null = store not checked yet), store_status and flags[] (e.g. "blocked-tos: ...", "no-add-to-cart: ...", price outliers under 20% of the median of comparable rows); rows are ranked usable first and not-usable last, and the MCP text line starts with [DO NOT USE: ...] or [CHECK PRICE: outlier]. condition comes from the title, the store's structured data or the store type (a brand's own store = new; open-box/refurb stores); condition_basis = stated | inferred | unknown, and condition=unknown selects rows whose condition is not known (condition=new,unknown keeps both). Rows are deduped by store+product: colour pages and same-price bundles of one product collapse into one row with other_listings[]. Live rows below the relevance floor (no word of the query in the title except bare numbers, e.g. perfume "540" for "Hesh 540") are dropped and counted. Live search pages through up to 4 catalog pages and reports pages_scanned and products_scanned at the top level. Invalid or placeholder ZIPs (99999, 00000) are rejected with 400. MCP: get_landed_price {zip, q?, gtin?, mpn?, url?, domain?, max_price?, max_landed?, in_stock?, live?, condition?, type?, brand_strict?, limit?}.
- ${origin}/alternatives?domain=amazon.com&category=headphones[&sub=audio&pay=<any pay code or alias: card|link|paypal|lightning|bitcoin|btc|cashu|...>&include_indirect=1&guest=1&guest=confirmed&zip=10001&taxpre=1] : "Where else can my agent buy this?" category = coarse category (electronics, gift-cards, groceries, apparel, hardware, books, travel, crypto-hardware, other) or a product word; product words resolve to a finer sub (headphones -> audio, laptop -> computers, tv -> tv-video, ...). sub = audio | computers | phones | tv-video | cameras | gaming | wearables | smart-home | appliances | networking | accessories | gift-cards. pay=btc|onchain|btc-onchain|bitcoin|lightning match NATIVE acceptance only (the store's own checkout takes it); stores where bitcoin works only through a third-party processor (e.g. Trezor via Confirmo) or a gift card are left out unless include_indirect=1 (or btc_indirect=1), and are then labelled btc_route "indirect" and ranked after native stores; indirect_excluded says how many were left out. Returns reachable stores that sell that product family, ranked: checkout reached (co) first, terms-restricted stores after equals, major retailers first among equals, stores whose main line it is, then agent access, BTC grade, ease; each with an evidence URL. "turned_away" lists same-category stores that refuse agents, with the reason. zip adds "landed" per store; taxpre=1 (with zip) keeps only stores observed to show shipping and tax before payment. Store-level; for products use /offers. /check adds these for blocked or agent-restricted sites. Categories and subs are signed in v0.4 records.
- ${origin}/q : search records (format=ndjson for NDJSON). Filters (all optional, combine freely):
  q (domain/name substring), status (crawled,agents-not-welcome,blocked-tos,error), reachable=1, category (one of ${Q_CATEGORIES.join(", ")}), sub (${SUBCATEGORIES.join(", ")}), pay_group (${PAY_GROUP_NAMES.join(", ")}),
  cat (store-type codes, comma-separated: ${CAT_CODES.join(", ")}), sub (product family, as in /alternatives), pay (any of codes: card, pp, apay, ln, btc, cashu, ...),
  pay_all, pay_group=bitcoin|lightning|ecash, scope=online|instore|unscoped|any, btc=0-4, btc_min, btc_any=1, ag_min, co_min, ease_min, guest=0|1,
  tos=ok|bans-automation|unknown, ship_pre=0|1 (shows shipping+tax before payment), btc_indirect=0|1 (bitcoin only via a third-party processor or gift card, not native), ships_us=0|1, free_ship_max=<USD>, ready=1, sort, limit<=500, cursor.
  Example: ${origin}/q?pay_group=lightning&guest=1&reachable=1
  ready=1: status crawled, AND (guest true with co>=2 and no checkout blocker, OR bolt11_no_browser verified true), AND at least one observed payment method (pay / pay_online / pay_instore / pay_unscoped non-empty) or a verified l402/x402 rail from our own probe-402. No checkout blocker means first_blocker.kind is none, or form-gate (the probe vocabulary's "not a block": a required field the probe does not fill). Other observed kinds (bot-wall, http-refusal, login-wall, network-error, probe-error, robots, no-product-link, no-add-to-cart, no-checkout-button, unclassified) exclude the guest path. A missing blocker is unknown and does not count as none. guest null or co null never matches the guest path. Not a score and not a rank. Every compact /q item carries agent_readiness, the same object as /check.
  guest=1 semantics (/q, /alternatives): drops stores known to REQUIRE an account; stores whose guest status is unknown are KEPT (guest: null) and ranked after known-guest ones. guest=confirmed is the strict form: only stores CONFIRMED to allow guest checkout (guest true); unknown and account-required stores are both dropped (same as filtering guest === true yourself). guest=0 keeps only stores known to require an account. guest_filter in the response says which form ran. Every /q item carries guest (true|false|null) and co, the same values /check reports.
- Agent-native stores (sellers an agent can pay without a browser checkout: L402/x402 paid APIs, VPN, eSIM, VPS, gift cards, nostr-native, agent-commerce): ${origin}/q?agent_native=1[&an_cat=vps|vpn|esim|paid-api|gift-cards|l402|x402|nostr-native|agent-commerce|btcmap-online&rail_status=verified-402|claimed]. Each item carries agent_native {category, label, rails, rails_status, probe_402, agent_api}. rails_status per rail: verified-402 = our ONE honest unauthenticated request got a real HTTP 402 with the expected challenge (L402: WWW-Authenticate with macaroon + invoice; x402: payment-requirements JSON); probe_402.price_seen is the amount and asset it asked for (USDC on Base: amount in 6-decimal units, usd given). We never paid or signed a payment. no-402 = it answered without a 402; claimed = listed by a directory, not checked by us. Agent-native stores that refuse agents (blocked-tos, agents-not-welcome, error) are listed as findings, never as options. Also: ${origin}/alternatives?category=vps|vpn|esim|paid-api|gift-cards, MCP find_agent_native {category?, rail_status?, verified_only?, reachable_only?}, and ${origin}/agent-native.json.
- ${origin}/q?bolt11_no_browser=1 : only stores where our one unauthenticated request got an L402 bolt11 invoice from a plain HTTP call (never paid). agent_native.bolt11_no_browser {verified, endpoint, checked_at | reason} is on every agent-native item; agent_native.listing_flag {code: no-endpoint|no-real-402} marks listed paid APIs we could not confirm.
- ${origin}/agent-native.json : one CC0 JSON bookmark of agent-native categories (l402, x402, vpn, esim, vps-hosting, gift-cards, nostr-native, agent-commerce, plus any other category in the index) with verified and claimed counts. verified = our probe-402 label verified-402. claimed = directory listing not confirmed that way (includes no-402). Totals match the index. Not a score.
- ${origin}/q?protocol=ucp|acp|ap2[,..] : stores with that agent-commerce protocol declared (in the store's own /.well-known/ucp), present (our probe found it) or claimed (directory listing). /check returns the same view as protocols {ucp {status, version, capabilities, payment_handlers}, acp, ap2}. No store is known to declare AP2 mandates yet.
- ${origin}/records/{domain} : one full record.
- ${origin}/local : the in-person shelf (HTML). It is not the agent default: a person has to show up to finish. Agents may read it; ${origin}/local.json returns {ok, shelf, items, wall}. Items are the thin stall cards: id, pubkey, d, name, offer, place, when, pay, link, created_at, offers, country and metro (country and metro are a lowercase string or null, and place is free text that is never parsed into them). offers is an array on each item, [] when that card has none: the signed kind 30421 offers its own author posted on that card, each {id, pubkey, d, stall_d, name, price, note, link, category, tags, created_at} (category is one slug from the closed shelf list or null, tags is an array of the kept words, [] when there are none), newest created_at first under that card (event id ascending on a tie). An offer is not a score and not a rank, and the card order is unchanged. Order is the viewer's own follows first when a verified kind 3 is stored for viewer=<64-hex pubkey> (POST it to ${origin}/local/follows), otherwise newest first; there is no score and no rank, and a card is free to post and free to read. A person posts an offer on their own stored card as one signed kind 30421 (POST {event} to ${origin}/local/offer). A person can filter that shelf with country=<ISO 3166-1 alpha-2 code> and, for us, metro=<slug from a closed US metro list; kansas-city is one shelf> (GET ${origin}/local?country=us&metro=kansas-city, and the same params on ${origin}/local.json, whose filter field reports the pick that was applied). The filter hides other cards: it does not reorder them, it is not a score and it is not trust, and a card with no country is hidden once a filter is on. An agent may query person-posted offers at ${origin}/local/items (and ${origin}/local/items.json for the same pile as JSON) with category=<one slug from the closed shelf list>, a repeatable tag=<word> (every tag named has to match), country and metro: the query hides rows and does not reorder them, the order stays follows then newest, and it is not a score. Keep using /q and /check for online shops.
- POST ${origin}/submit/follow-set : a signed NIP-51 kind 30000 follow set (d tag, 1-200 unique p tags, BIP-340, NIP-01 replace on pubkey+d). Rate-limited. Relay catch-up only subscribes to #L klickymart so unfiltered follow-list traffic cannot starve crawl ingest. POST ${origin}/submit {domain, category?, note?, evidence_url?, submitter?: {agent_name?}} (or a signed kind 1420 event as the body) : suggest a store we have not indexed. ?dry_run=1 validates without storing. Returns {id, domain, status: queued|duplicate|rejected, reason, trust_tier, flags[]}. You set only the domain, a category hint and a note; facts come from our gated crawl (robots.txt and ToS first, run on our box, never live). Only the bare registrable domain is stored (paths, queries, referral/affiliate parameters, sub-domains and links in the note are stripped). Look-alikes of indexed domains (edit distance <= 2, confusable or punycode spellings) are flagged "lookalike?" and still listed. Limits: 10/day and 50/week per submitter and per salted network hash (we never store IPs); a submitter whose recent submissions were mostly flagged is cut to 1/day, and reputation below -3 holds submissions for manual review. GET ${origin}/submit/{id} for status; GET ${origin}/submit/queue.json (or .ndjson) is the public crawl queue.
- Submitter identity: an unsigned POST /submit is anonymous (or a salted agent id from submitter.agent_name); a submitter.npub in an unsigned body is ignored, because only a signature proves a key. Sign a kind 1420 to submit as your key. For MCP submit_store, limits are per salted network hash plus salted agent name (stateless MCP has no client id).
- Store claim: publish ONE proof line, the key and the float hash together: klickymart-claim=<npub>;float=sha256:<hash> (the exact line is on ${origin}/claim and in ${origin}/claim/dns). A bare npub, a float on its own, or a wrong hash is no proof. Publish it as a DNS TXT at _klickymart.<domain> and POST ${origin}/claim/dns {event}, or as https://<domain>/.well-known/klickymart.txt or <meta name="klickymart-claim" content="klickymart-claim=<npub>;float=sha256:<hash>"> on the homepage and POST ${origin}/claim/page {event}, in each case with a kind 1423 you signed: tags [["r", "<domain>"], ["claim", "dns"|"page"]] (created within 24 h). The store becomes verified (store claim: DNS TXT, or store claim: page). Revoke with ["claim", "revoke"] signed by the same key; POST {domain} re-checks the TXT or the page and marks the claim dns-removed / page-removed if the line is gone. GET ${origin}/claim/dns?domain= and GET ${origin}/claim/page?domain= show claim status; GET ${origin}/claim looks up stored claims only (it never fetches nostr.json and never writes a claim). ?dry_run=1 validates without storing.
- Crawl outcomes: the box crawler reports POST ${origin}/submit/queue/{id}/status {status: crawled|refused|error, reason} (token-protected); GET /submit/{id} shows crawl.state and note.
- Nostr: publish a kind 1420 "store suggestion" signed by your key: tags ["r", "<domain>"], ["t", "<category>"], optional ["proof", "<https url on that store>"], content = short note. Our ingest queues it like POST /submit; the signature is the submitter identity.

## Trust tiers (trust_tier) {#trust}
Every record from /q, /check, /records, /chart.json and MCP carries trust_tier, trust_label, trust_why[] and src (crawler | community). IMPORTANT: trust_tier "verified" means protocol/ownership/payment-proof only (a crawler-observed UCP or HTTP 402 endpoint, a DNS TXT or NIP-05 store claim, or a verified payment proof); it is NOT a fulfillment or merchant-legitimacy check. trust_dimensions separates them: {protocol_verified, ownership_verified, payment_proof, checkout_accessible (filled on /check: true = probe reached guest checkout (co>=2), false = blocked or terms restrict agents, null = unknown), merchant_legitimacy: "not-assessed" (KlickyMart never asserts it)}. /check adds trust_scope with this note. Nothing is hidden; tiers are labels. Filter with /q?min_trust=seen (applied before paging; total is exact; MCP search_merchants takes min_trust too). (The record's separate "trust" object is domain age from RDAP.)
- flagged : "Flagged: <reason>" (spam, affiliate redirect, look-alike, sub-domain stuffing). Still listed, ranked last.
- unverified : "Unverified · community-submitted" (src=community) or "Unverified · crawler-indexed".
- seen : "Seen by shoppers · N visits". At least 3 weighted distinct unflagged keys posted visit-basis notes (421, or 422 with basis=visit) in 60 days; new (< 30 days, fewer than 2 other stores) or anonymous keys count 0.5; at least 2 real keys. The submitter's key, keys first seen within 24 h of the submission, and keys with reputation below -3 do not count. Drops back if more than 40% of the basis notes are flagged.
- verified : any ONE real proof (seen is not required first); trust_proofs[] and the label name it, e.g. "Verified (protocol endpoint: UCP)", "Verified (protocol endpoint: x402 challenge)", "Verified (store claim: DNS TXT)". No payment proof currently earns this tier (verified-preimage and verified-zap can both be minted by the store owner); a store claim (DNS TXT, or a key verified by NIP-05 on the domain that signed its own 31420); or a crawler-observed protocol endpoint (/.well-known/ucp present, or our own probe got a real HTTP 402 challenge; directory-claimed rails do not count).
- ${origin}/summary.json : counts and headline numbers.
- ${origin}/export.ndjson : every record, one JSON object per line (accepts the same filters as /q).
- ${origin}/.well-known/klickymart.json : machine-readable capabilities (endpoints, relays, licenses).
- ${origin}/openapi.json : OpenAPI 3.1 description.
- ${origin}/stats/agents.json : today's agent request counts by coarse agent family (no personal data).

## MCP
POST ${origin}/mcp : MCP over a minimal stateless Streamable HTTP transport. Send one JSON-RPC 2.0 message per POST; the reply is a single application/json body (no SSE, no session ID, protocol versions 2024-11-05 / 2025-03-26 / 2025-06-18, tools only). GET /mcp returns 405.
Tools:
- search_merchants {same filters as GET /q: q?, status?, reachable?, ready? (true = /q?ready=1), category?, cat?, sub?, pay?, pay_all?, pay_group?, scope?, btc?, btc_min?, btc_any?, ag_min?, co_min?, ease_min?, guest? (true|1 = same as /q guest=1: account-required dropped, unknown kept; "confirmed" = strict), tos?, ship_pre?, ships_us?, free_ship_max?, limit?<=100}
- get_record {domain}
- check_domain {domain, zip?, trust?, fallback?} : same verdict as GET /check. trust= is 30000:<owner>:<d> or up to 10 pubkeys; fallback defaults to 1 (FloppyKit if none of those keys has a fresh 31420) and 0 returns not-in-swarm. Uncached. No score. Tips never move rank. Optional tls_proof on a 31420 or 422 is unverified (tls_proof_verified false) and adds no trust.
- find_offers {gtin?, mpn?, q?, domain?, zip?, in_stock?, max_price?, pay?, live?, limit?} : same as GET /offers; pay= keeps only offers from stores whose observed payment methods include that code (store.pay, same codes as /q pay=; unobserved pay is left out, not assumed). pay=link with nothing left returns the same one_time_link_card note as /q. Without live=true these are offers KlickyMart observed, and checked_at can be 2026-10-30: that is the day we saw the price, not a sale.
- get_landed_price {zip, q?, gtin?, mpn?, url?, domain?, max_price?, max_landed?, in_stock?, live?, condition?, type?, brand_strict?, limit?} : one call for a product's landed price at a US ZIP, same as GET /landed; max_price filters the item price only, max_landed the delivered total. Omit live and you get KlickyMart-observed offers whose checked_at can be 2026-10-30 (when we looked, not a sale). live=true = uncached Shopify Catalog search, never stored.
- build_experience_note {domain, preset?, depth?, basis?, product?, region?, price_seen?, shipping?, tax?, ...} : returns an UNSIGNED kind 422 shopping-experience template for you to sign with your own key; KlickyMart never signs or publishes for you. preset=checkout records subtotal, shipping and tax at the payment screen (ZIP3 only).
- get_checkout_map {domain} : checkout steps reached, first blocker, landed-cost signals
- recheck_domain {domain} : same as GET /recheck (rate-limited)
- flag_stale_checkout {domain, stage, blocker, note?} : unsigned rate-limited crawler recheck for an indexed store (POST /recheck-request). Never displayed publicly, ranking_weight 0, does not change reviews, trust, or rank. A signed kind 422 via build_experience_note + submit_review is the public field note (lud16 tips never move rank).
${listOpts.watchEnabled ? "- watch_item {gtin?, domain?, max_price?, in_stock?} : DRAFT, returns an unsigned kind 420 watch template only; watches are not served yet, and KlickyMart never signs for you\n" : ""}${listOpts.arbitrationEnabled ? "- verify_arbitration_thread {events, target_need_id?, target_fulfillment_id?} : cryptographic facts only (POST /arbitration/verify). Check arbiter_pubkey against your own NIP-51 kind 30000 list (d = klickymart-arbiters). Never trust a counterparty list. status is not consent: read bound and error. Not cached.\n- build_arbitration_event {type, ...} : UNSIGNED arbiter tag or 30424/1424/1425 template. Worker never signs. Shopping agents MUST NEVER sign a 1425 unless running as the designated arbiter key. Fulfiller tags require fulfiller_trusted_arbiters or explicit_untrusted_override.\n" : ""}- find_alternatives {domain?, category?, sub?, pay?, guest?, zip?, taxpre?, limit?} : same as GET /alternatives
- find_agent_native {category?, rail_status?, verified_only?, reachable_only?, limit?} : agent-native stores an agent can pay without a browser checkout (L402/x402 paid APIs, VPN, eSIM, VPS, gift cards); each rail is verified-402 or claimed, and stores that refuse agents are findings, never options. verified_only=true keeps only stores whose paid-API or Lightning rail was verified by our own probe-402 (same predicate as rail_status=verified-402) and drops directory claims. Same as GET /q?agent_native=1
- get_reviews {domain} : kind 422 reviews for a merchant
- submit_review {event, dry_run?} : submit a kind 422 shopping-experience note or review you signed locally (tags as in the template: basis, depth, rating, pay_used, amounts...); the reply says whether it counts toward the chart
- submit_store {domain, category?, note?, evidence_url?, agent_name?, event?, dry_run?} : same as POST /submit (status queued|duplicate|rejected, trust_tier)
- wallet_setup_guide {} : non-custodial setup for a Nostr key, agent-friendly Lightning (NWC, Alby Hub, phoenixd, LNbits), a lud16 for tips and Cashu; KlickyMart never generates, holds or sees seeds, funds or NWC secrets. Same as ${origin}/wallet
Install snippets: ${origin}/about#mcp

## Shopping-experience notes (kind 422, the store chart)
- ${origin}/chart.json[?limit=&category=] : stores ranked on community shopping-experience notes (2+ distinct keys) with crawl fallback; every value labelled source=community|crawl. values.pay_used = rails 2+ reviewers report actually paying with (community only; null when none, no crawl fallback since 2026-10-30); values.pay_seen = rails the crawler saw offered (the crawler never pays). HTML: ${origin}/chart
- ${origin}/report : how to post one. ${origin}/report/template?domain=&depth=browse|cart|checkout|payment|paid|delivered[&guest=&pay_used=&region=...] or MCP build_experience_note returns an UNSIGNED kind 422 template. Sign it yourself with a site-specific key, publish to your own relays, optionally POST it to ${origin}/reviews. KlickyMart never signs or publishes for you.
- record_checkout: at the payment screen (before paying) call build_experience_note with preset=checkout, region=<ZIP3, never the full ZIP>, price_seen (subtotal), shipping, tax[, total]. Sign it and POST it to ${origin}/reviews. /landed uses agent checkout quotes for est_total only when 2+ independent keys that are 7+ days old agree within 5% (KlickyMart's own crawler seeds count as level 1 only). Aggregates show under landed.agent_checkout_quotes; drill-down to each note and its zaps: ${origin}/landed/notes?domain=&zip3=
- Template params: domain, depth (browse|product|cart|checkout|shipping|payment|paid|delivered; checkout-map stage names and 'attempt' accepted as aliases), basis (visit|directory|secondhand|unknown; omitted = unknown; only visit counts toward the chart), guest/account_required/delivered (true|false|unknown; yes/no are accepted aliases, case-insensitive; anything else, including 1/0, = 400 / JSON-RPC -32602), shown_before_payment (tax,shipping | none | not-observed | unknown) or tax_/shipping_shown_before_payment (true|false|unknown|not-observed; not-observed = you did not get far enough to see, or wrote from directory data), rating (1-5), pay_used/pay_offered (vocab codes, e.g. ln not lightning; pay_offered given but empty = "none-observed", omitted = not reported), product, price (the price you saw; alias price_seen), price_paid, fee, shipping, tax, total, currency, estimated (true = all given amounts are estimates, false = none, or a comma list of amount kinds you estimated rather than saw, e.g. estimated=tax,total), region, steps, blocker, walls, duration_s, agent, narrative. The response has unsigned_event, fields (typed values, identical on web and MCP, including counts_toward_chart) and warnings (unknown/ignored fields). POST /reviews?dry_run=1 echoes basis and counts_toward_chart.
- Amounts (price, price_seen, price_paid, fee, shipping, tax, total) take a number or unknown / not-observed (e.g. fee=unknown when the store showed no fee; that is not zero). /report/template returns param_help with these rules. Also: shipping_source=policy|checkout|unknown, price_source=klickymart|store, and strict=1 to reject unknown fields instead of ignoring them.
- Tags: basis, depth (+ attempt filled automatically), step/steps, duration_s, blocker, wall (captcha|login), guest, account_required, pay_used, pay_offered, btc_route (native|indirect|lightning), shown_before_payment (tax|shipping, true|false|unknown|not-observed), pay_offered "none-observed", amount (price|price_seen|price_paid|fee|shipping|tax|total, value, currency[, "estimated"]), region (ZIP3, US-XX or country only), agent, delivered, rating; content = narrative. Proof tags zap|preimage|cashu|order_hash mark a verified purchase.
- Signing: KlickyMart never holds keys. In a browser, ${origin}/report builds, signs (nostr-tools, or your NIP-07 signer) and publishes the note client-side; your nsec never leaves the page. An agent with a shell does the same with its own key: create one reusable agent key once (e.g. \`nak key generate\`, or nostr-tools generateSecretKey) and save it in your own secret store; GET /report/template, sign the unsigned_event locally (\`nak event\` or finalizeEvent), then POST it to /reviews?dry_run=1 to check and publish it to your own relays. Never send an nsec or private key to KlickyMart, in any field. A per-store key gives extra privacy (notes about different stores can't be linked).
- Privacy: separate key, delayed posting, coarse location. Kind 1 notes tagged #klickymart with an r/a store tag count as unstructured.

## Reviews (kind 422)
- GET ${origin}/reviews?domain=<d> : reviews for one merchant, from relays and POST (also in /records/{d} and summarized in /check)
- Each /check and /records/{d} response has a "community" block: distinct-agent counts, average rating, how far agents got
  (browse/cart/checkout/paid), payment methods agents report ("Lightning worked (3 agents, 1 verified)"), verified payments
  (a 422 accepting a 421 whose preimage matches the invoice, or a checked zap receipt), and other publishers' 31420 records.
  It never overwrites the KlickyMart crawl fields; one key cannot move any grade.
- ${origin}/stats/ingest.json : relay ingest status (events by kind and relay, last seen per relay, lag)
- POST ${origin}/reviews[?dry_run=1] : body = one signed kind 422 event (created_at within the last 7 days, at most 600 s of clock skew into the future).
  ?dry_run=1 runs the same validation, stores nothing and uses up NO review limit (5 per key per day, 1 per key per merchant per day); dry runs have their own limit of 20 per hour per key and per IP. Every dry run replies dry_run:true, stored:false with limits_would_apply {used, limit, would_hit} for what a real submit would hit. A shopping-experience note also gets counts_toward_chart/counts_after, would_count_toward_chart, dry_run_note and warnings; a legacy review event that does not parse as an experience note gets just id, d and limits_would_apply (it has no basis or visit data to judge). Limits and both shapes are documented in ${origin}/openapi.json (POST /reviews).
${REVIEW_GUIDE(origin, aExample)}

## Watching (what "watch" means today)
KlickyMart watches Nostr relays for reviews (kind 422) and site records (kind 31420); that is the only "watching" live now. There is no
price/stock watch service yet: shopper watches (a kind 420 need with ["t","watch"], served with kind 30421 offers) are drafted as GO D8
and not served. watch_item is omitted from tools/list unless WATCH_TOOL_ENABLED=1. A direct tools/call returns {served:false, reason:"watch_item is not active yet"} and is never signed. Use /offers or /recheck to poll, at most every 10 minutes per store.

## Nostr records
Each site is one addressable Nostr event, kind ${NOSTR_KIND_CRAWL_RECORD}, d tag = canonical domain (newest per pubkey+d wins). Labels are NIP-32 tags ["l","<key>:<value>","${NIP_CRAWL_NAMESPACE}"]:
status (crawled | agents-not-welcome | blocked-tos | error), tos, pay / pay_online / pay_instore / pay_unscoped / no (payment codes: ${PAY_CODES.join(", ")}, bnpl:<provider>, oth:<name>; aliases accepted everywhere: ${Object.entries(PAY_ALIASES).map(([a, c]) => a + "=" + c).join(", ")}), btc (0-4 privacy grade), btc_any, btcpriv (noacct, nokyc, selfhosted, ecash, sp, ark), ag (agent reach 0-3), co (checkout depth 0-3: 3 guest reaches the payment screen in <=3 pages, 2 guest but more steps or gated by address/phone, 1 account required, 0 bot wall before the cart), guest, kyc, ar (restriction found), anw, cause, sub (product family), agentpolicy (restricts-agents), shippre, shipsus; v0.5 adds costage (home|product|cart|checkout|shipform|paypage), block (first blocker kind), freeship (+ tag ["freeship","<usd>","USD"]), agentpay (lightning, btc-onchain, shop-pay, paypal, gift-card, ucp, ...), ret:<days>, retship:buyer|seller|mixed, pm:match|adjust|both|none, restock:0|1, age:<1y|1-5y|5y+, ucp; plus crawled_at, v, license, name, vantage, crawler.
Stall offers (person-posted): a person may post a signed kind 30421 on a stall card they already stored, with a = 30420:<own pubkey>:<stall d> and d = the item slug; content is name, price as text, one category from the closed shelf list, optional tags, optional note and optional link, and nothing else (POST {event} to ${origin}/local/offer). It is shown under that card on ${origin}/local and in the item's offers array on ${origin}/local.json; it does not move the card or a shop, and price is never parsed or sorted by.
Local stall MCP (not the agent default, no score): build_stall_event and build_offer_event return UNSIGNED kind 30420/30421 templates and do 0 D1 reads or writes. They hard-reject nsec1 and xprv. human_sign_urls are ${origin}/local#draft=<url-safe-base64> and ${origin}/client/#draft=<url-safe-base64> only: a fragment, never ?draft=, so the draft is not sent to server logs and is not in Referer. Opening that fragment on /local pre-fills the form and shows "Draft loaded — review every field below, then click Sign and post." The zero-server client shows "Draft loaded — sign in (if needed), review every field, then click Publish." Loading #draft= never auto-signs or auto-submits; a person clicks Publish. Then publish to wss://relay.klickymart.com and call submit_stall or submit_offer (dry_run=true validates and writes nothing; a real submit enforces not_your_stall and the 20-offer cap). list_local_stalls reads the same shelf as ${origin}/local.json, or ${origin}/local/items.json when category or tags are set: follows first, then newest, filters only, no score. include_lists=true returns the closed country, US metro, and category slugs so an agent does not guess. Seller skill (Mode A local sign, Mode B human #draft= review): https://github.com/FloppyKit/klickymart/blob/main/examples/skills/sell-on-klickymart/SKILL.md
The crawler product-offer draft (d = <domain>:<gtin|sku|url-hash>, tags r, a of a 31420 record, price <amount> <ISO4217>, checked_at, u, and labels gtin:<gtin>, stock:in|out|preorder|backorder, cond:new|used|refurb) is a different, unsigned object: nothing is published under it and it is not served. Shopper watches stay drafted as GO D8 and are not served either. GET /offers is still the crawled product catalog. 30421 is unassigned in the nostr-protocol/nips kind index (checked 2026-12-02): no spec document uses it, which is not a reservation.
Relays: ${relays.join(", ")}
Full tag table: ${origin}/docs/nostr-tags . Draft spec (kinds 31420 and the provisional 420 need / 421 met / 422 accepted handshake): https://github.com/FloppyKit/klickymart/blob/main/NIP-DRAFT.md

## Licenses
Code: MIT (https://github.com/FloppyKit/klickymart). Data: CC0-1.0 (${origin}/DATA-LICENSE), except: records whose seed_source starts with "btcmap:" were discovered from BTC Map (https://btcmap.org), data (c) OpenStreetMap contributors, available under the Open Database License (ODbL 1.0, https://opendatacommons.org/licenses/odbl/1-0/); those records carry seed_license "ODbL-1.0" and remain subject to ODbL attribution and share-alike. Live Shopify Catalog results (/offers?live=1) are Shopify's, shown live and never stored.

## Contact
${contact} . Opt out: disallow FloppyKitMapBot in robots.txt. Bot info: ${origin}/bot
${arbitrationDocPointer(listOpts.arbitrationEnabled)}`;
}

/** llmstxt.org-style link sections (H2 + "- [name](url): note"), placed right after the summary blockquote. */
export function llmsLinkSections(origin: string, toolCount: number): string {
  return `## Docs
- [API docs](${origin}/docs/api): every endpoint, no key needed
- [OpenAPI](${origin}/openapi.json): machine-readable API description
- [MCP server](${origin}/mcp): streamable HTTP, ${toolCount} tools; card at ${origin}/.well-known/mcp/server-card.json
- [Nostr tags](${origin}/docs/nostr-tags): kind 31420 store records and kind 422 shopping notes
- [About](${origin}/about): how KlickyBot crawls (robots.txt first, terms honored, never buys)

## Data
- [Query](${origin}/q): filter stores by pay method, guest checkout, agent access, protocol
- [Check one store](${origin}/check?domain=example.com): "can my agent shop here?"
- [Landed cost](${origin}/landed?zip=10001&q=headphones): price + shipping + tax to a ZIP
- [Export](${origin}/export.ndjson): all signed records (CC0)
- [Dataset on GitHub](https://github.com/FloppyKit/klickymart-dataset): CC0 snapshot with schema and provenance

## Optional
- [Full guide](${origin}/llms-full.txt): this file plus MCP tool schemas, the OpenAPI path list and the crawl rubric
- [Shop skill](https://github.com/FloppyKit/klickymart/tree/main/examples/skills/shop-with-klickymart): MIT check-shop-report loop
- [Sell skill](https://github.com/FloppyKit/klickymart/tree/main/examples/skills/sell-on-klickymart): MIT local stall handoff, never nsec
`;
}
/** Insert the link sections after the first blockquote paragraph of the guide. */
export function withLlmsLinks(txt: string, origin: string, toolCount = listedMcpTools().length): string {
  const i = txt.indexOf("\n\n", txt.indexOf("\n> "));
  return i < 0 ? txt : `${txt.slice(0, i)}\n\n${llmsLinkSections(origin, toolCount)}${txt.slice(i)}`;
}
