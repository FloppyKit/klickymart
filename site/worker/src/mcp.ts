import { AN_ALT_CATEGORIES, AN_CATS } from "./agent-native";
import { WALLET_GUIDE } from "./wallet";
import { CONDITION_FILTERS, PRODUCT_TYPES } from "./product-quality";
import { flagPrefix } from "./row-flags";
import { Q_BOOL_FILTERS, Q_CATEGORIES, STATUS_VALUES, CAT_CODES, SUBCATEGORIES, PAY_CODES, PAY_ALIASES, PAY_GROUP_NAMES, ALT_PAY_FILTERS, BLOCKER_KINDS } from "./vocab";
import type { QueryParams } from "./query";
import { validateQueryParams } from "./query";
import { REVIEW_LIMITS } from "./reviews";
import { handleLocalMcpTool } from "./stall-mcp";

/** A3: the POST /reviews 200 description's limits_would_apply part is generated from the same REVIEW_LIMITS constants the
 * dry-run response (limitsPreview in router.ts) is built from, so the documented limit numbers cannot drift from the real
 * limits_would_apply object. A test diffs the description against a real dry-run response, field for field. */
const LIMITS_WOULD_APPLY_DOC = `limits_would_apply {per_key_per_day {limit ${REVIEW_LIMITS.perPubkeyPerDay}, used, would_hit}, per_key_per_merchant_per_day {limit ${REVIEW_LIMITS.perPubkeyPerDomainPerDay}, used, would_hit}, global_per_day {limit ${REVIEW_LIMITS.globalPerDay}, used, would_hit}, per_key_notes_per_day {limit ${REVIEW_LIMITS.perPubkeyPerDay}, used, would_hit}, any_limit_would_hit[] (the entries whose would_hit is true), note} - read-only, a dry run takes nothing`;

/** POST /mcp body cap. A max-size signed review (REVIEW_LIMITS.maxBytes) plus the JSON-RPC envelope still fits. */
export const MCP_BODY_MAX = REVIEW_LIMITS.maxBytes + 4096;

export interface OpenApiFlags {
  takedown?: boolean;
  keyRecords?: boolean;
  signedResults?: boolean;
  snapshotDigest?: boolean;
  checkoutQuotes?: boolean;
  pendingQueue?: boolean;
  facilitate?: boolean;
  arbitration?: boolean;
}

export function buildOpenApi(origin: string, flags?: OpenApiFlags): Record<string, unknown> {
  const spec = {
    openapi: "3.1.0",
    info: {
      title: "KlickyMart Agent API",
      version: "0.5",
      description: "Query the signed map of where agents can shop.",
    },
    servers: [{ url: origin }],
    paths: {
      "/q": {
        get: {
          summary: "Search merchant records",
          parameters: [
            { name: "q", in: "query", schema: { type: "string" } },
            { name: "status", in: "query", schema: { type: "string" } },
            { name: "category", in: "query", schema: { type: "string", enum: Q_CATEGORIES } },
            { name: "cat", in: "query", schema: { type: "string" } },
            ...Q_BOOL_FILTERS.filter((n) => n !== "guest").map((n) => ({ name: n, in: "query", schema: { type: "string", enum: ["0", "1"] } })),
            { name: "guest", in: "query", schema: { type: "string", enum: ["0", "1", "confirmed"] }, description: "1 = drop stores known to REQUIRE an account; unknown guest status is kept (guest null) and ranked after confirmed-guest stores. confirmed = strict: only stores confirmed to allow guest checkout. 0 = only stores known to require an account" },
            { name: "ready", in: "query", schema: { type: "string", enum: ["1"] }, description: "1 = where an agent can actually finish buying: status crawled, and (guest true with co>=2 and no checkout blocker, or verified bolt11_no_browser), and at least one observed pay method or a verified l402/x402 rail. Not a score. Unknown guest/co/blocker stays out; null is not false." },
            { name: "pay", in: "query", schema: { type: "string" } },
            { name: "agent_native", in: "query", schema: { type: "string", enum: ["0", "1"] }, description: "1 = agent-native stores only (L402/x402 paid APIs, VPN, eSIM, VPS, gift cards, nostr-native, agent-commerce)" },
            { name: "an_cat", in: "query", schema: { type: "string", enum: [...AN_CATS, ...Object.keys(AN_ALT_CATEGORIES)] }, description: "agent-native category (vps, vpn, esim, paid-api, gift-cards, or a raw an_cat)" },
            { name: "rail_status", in: "query", schema: { type: "string", enum: ["verified-402", "claimed"] }, description: "verified-402 = our one unauthenticated request got a real HTTP 402 challenge (never paid); claimed = listed by a directory only" },
            { name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 500 } },
            { name: "min_trust", in: "query", schema: { type: "string", enum: ["flagged", "unverified", "seen", "verified"] }, description: "Minimum trust_tier (every item carries trust_tier, trust_label, trust_why, src)" },
          ],
          responses: {
            "200": {
              description: "Query results. Every item carries d, name, co and guest (true | false | null: the same values /check reports), plus trust_tier/trust_label/trust_why/src", 
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["version", "total", "count", "items", "filter_ms"],
                    properties: {
                      version: { type: "string" },
                      total: { type: "integer" },
                      count: { type: "integer" },
                      next: { type: ["string", "null"] },
                      filter_ms: { type: "number" },
                      items: { type: "array", items: { type: "object" } },
                    },
                  },
                },
              },
            },
            "400": { description: "Bad parameter" },
          },
        },
      },
      "/records/{domain}": {
        get: {
          summary: "Get one record",
          parameters: [{ name: "domain", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "Record payload" },
            "404": { description: "Not found" },
          },
        },
      },
      "/export.ndjson": { get: { summary: "NDJSON export", responses: { "200": { description: "NDJSON stream" } } } },
      "/stats": { get: { summary: "Aggregate stats", responses: { "200": { description: "Stats JSON" } } } },
      "/check": { get: { summary: "One store (domain=) or up to 10 (domains=a,b,c): pay, checkout map, policies, trust, landed-cost parts for a ZIP", description: "Top-level co/checkout, guest, agent_access and btc/btc_grade come from the same row as /alternatives. checkout_map.first_blocker.kind is one of: " + BLOCKER_KINDS.join(", ") + ". agent_readiness is a factual summary (ready, guest_confirmed, checkout_stage_reached, first_blocker, shipping_shown_before_pay, no_browser_pay) with no numeric score; unknown fields stay null, never false. Optional trust= is a NIP-51 coordinate 30000:<64-hex>:<d> or up to 10 pubkeys (hex or npub). fallback=1 (default) serves FloppyKit when no trusted swarm key has a fresh 31420; fallback=0 returns not-in-swarm. trust and fallback responses are uncached (private, no-store) and never replace the default /check cache. Selection is list order then NIP-01; no score; tips do not rank. An optional tls_proof tag is unverified and adds no trust.", parameters: [{ name: "domains", in: "query", schema: { type: "string" }, description: "batch: 1-10 comma-separated domains" }, { name: "domain", in: "query", required: true, schema: { type: "string" }, description: "Store hostname" }, { name: "zip", in: "query", required: false, schema: { type: "string" }, description: "5-digit US ZIP for landed-cost parts" }, { name: "trust", in: "query", required: false, schema: { type: "string" }, description: "30000:<64-hex-owner>:<d> or up to 10 comma-separated 64-hex/npub pubkeys. Uncached." }, { name: "fallback", in: "query", required: false, schema: { type: "string", enum: ["0", "1"] }, description: "1 (default) = FloppyKit snapshot if the trusted list has no fresh record. 0 = not-in-swarm. Uncached." }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/agent-native.json": { get: { summary: "Verified vs claimed counts for agent-native categories (l402, x402, vpn, esim, vps-hosting, gift-cards, nostr-native, agent-commerce). CC0. Not a score.", responses: { "200": { description: "JSON" } } } },
      "/alternatives": { get: { summary: "Where else can my agent buy this? Ranked stores in a coarse category", parameters: [{ name: "domain", in: "query", required: false, schema: { type: "string" }, description: "Store you were blocked at" }, { name: "category", in: "query", required: false, schema: { type: "string" }, description: "Coarse category or product word (headphones, gift card); agent-native categories: vps, vpn, esim, paid-api, gift-cards" }, { name: "sub", in: "query", required: false, schema: { type: "string" }, description: "Product family" }, { name: "pay", in: "query", required: false, schema: { type: "string" }, description: "lightning | btc | cashu" }, { name: "guest", in: "query", required: false, schema: { type: "string", enum: ["0", "1", "confirmed"] }, description: "1 = drop stores known to REQUIRE an account; unknown guest status is kept (guest null) and ranked after confirmed-guest stores. confirmed = strict: only stores confirmed to allow guest checkout. 0 (or false) = no guest filter" }, { name: "zip", in: "query", required: false, schema: { type: "string" }, description: "5-digit US ZIP" }, { name: "taxpre", in: "query", required: false, schema: { type: "string" }, description: "1 = only stores observed to show tax before payment (with zip)" }, { name: "limit", in: "query", required: false, schema: { type: "integer" }, description: "Max items" }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/offers": { get: { summary: "Product offers observed on store pages (JSON-LD / Shopify JSON); live=1 adds live Shopify Catalog results (never stored)", parameters: [{ name: "q", in: "query", required: false, schema: { type: "string" }, description: "Product words; synonyms like ANC / noise-cancelling / over-ear are expanded" }, { name: "gtin", in: "query", required: false, schema: { type: "string" }, description: "GTIN/UPC/EAN" }, { name: "mpn", in: "query", required: false, schema: { type: "string" }, description: "Manufacturer part number" }, { name: "domain", in: "query", required: false, schema: { type: "string" }, description: "Limit to one store" }, { name: "zip", in: "query", required: false, schema: { type: "string" }, description: "5-digit US ZIP for landed cost" }, { name: "in_stock", in: "query", required: false, schema: { type: "string" }, description: "1 = in stock only" }, { name: "max_price", in: "query", required: false, schema: { type: "number" }, description: "USD" }, { name: "pay", in: "query", required: false, schema: { type: "string" }, description: "Only offers from stores whose observed payment methods include this code (any code or alias from /q pay=, e.g. ln, lightning, btc, card, paypal, gift-cards). A store whose pay methods were never observed is left out, not assumed, so an unobserved code keeps nothing; the response carries pay_filter with the applied codes. The filter runs before limit, so count, total and items all describe the filtered set (a match that would have ranked past the first page still comes back on page 1). pay=link with nothing left returns the same one_time_link_card note as /q empty_note" }, { name: "live", in: "query", required: false, schema: { type: "string" }, description: "1 = add live Shopify Catalog results" }, { name: "limit", in: "query", required: false, schema: { type: "integer" }, description: "Max items" }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/recheck": { get: { summary: "Re-read robots.txt and home status for an indexed store now (rate-limited)", parameters: [{ name: "domain", in: "query", required: true, schema: { type: "string" }, description: "Indexed store hostname" }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } }, post: { summary: "Same as GET", parameters: [{ name: "domain", in: "query", required: true, schema: { type: "string" }, description: "Indexed store hostname" }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/recheck-request": { post: { summary: "Queue an indexed store for a crawler recheck (unsigned flag_stale_checkout). Never displayed publicly. ranking_weight 0. Does not change reviews, trust, or rank.", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["domain", "stage", "blocker"], properties: { domain: { type: "string" }, stage: { type: "string", enum: ["product", "cart", "checkout", "payment"] }, blocker: { type: "string", enum: ["captcha", "login-wall", "robots", "payment-failed", "out-of-stock", "changed-url"] }, note: { type: "string", maxLength: 140, description: "optional; URLs stripped and never stored" } } } } } }, responses: { "200": { description: "{ok:true, queued_for_crawler:true, ranking_weight:0, public_display:false}" }, "400": { description: "bad domain, stage, or blocker" }, "429": { description: "rate limited (5/hour per salted IP, 100/day global)" } } } },
      "/facilitate": { get: { summary: "Facilitator npub, limits and usage. While facilitation is paused this returns 503 facilitation_paused", responses: { "200": { description: "JSON (facilitation enabled)" }, "503": { description: "facilitation_paused: facilitation is switched off; nothing is signed" } } }, post: { summary: "PAUSED (returns 503 facilitation_paused). Get a kind 421 signed by KlickyMart as FACILITATOR (not the store) after a payment-proof check; returned unpublished", responses: { "200": { description: "signed event" }, "400": { description: "bad proof/param" }, "409": { description: "store claimed its listing" }, "429": { description: "rate limited" }, "503": { description: "facilitation_paused, or not configured" } } } },
      "/wallet": { get: { summary: "Non-custodial wallet setup page", responses: { "200": { description: "HTML" } } } },
      "/app": { get: { summary: "Nostr-app login (NIP-07, NIP-46, local nsec in the browser) and filtered feeds; strict CSP", responses: { "200": { description: "HTML" } } } },
      "/auth/challenge": { get: { summary: "One-time login challenge (sign a kind 27235 event with u, method, challenge tags)", responses: { "200": { description: "JSON" }, "503": { description: "login not configured" } } } },
      "/auth/login": { post: { summary: "POST {event: signed kind 27235}. Verifies the signature and one-time challenge; sets an HttpOnly session cookie. Never send a key.", responses: { "200": { description: "JSON" }, "400": { description: "bad event or used challenge" }, "403": { description: "cross-origin" }, "429": { description: "rate limited" } } } },
      "/auth/me": { get: { summary: "Pubkey of the current session, or null", responses: { "200": { description: "JSON" } } } },
      "/auth/logout": { post: { summary: "Clear the session cookie", responses: { "200": { description: "JSON" } } } },
      "/feed.json": { get: { summary: "Signature-verified events from the KlickyMart index. Filters: kind (31420,420,421,422,1), store, tag, author (hex), limit, until. Kind 1 requires #klickymart.", responses: { "200": { description: "JSON" }, "400": { description: "bad filter" } } } },
      "/feed/list-check": { post: { summary: "Verify a user-signed NIP-51 kind 30015 feed list (d = klickymart-feed:<name>). Nothing is stored or published.", responses: { "200": { description: "JSON" }, "400": { description: "invalid list" }, "429": { description: "rate limited" } } } },
      "/tip-ready.json": { get: { summary: "tip-ready badges for up to 50 pubkeys (kind 0 lud16/lud06 answers a LUD-06 payRequest). Display only, ranking_weight always 0.", responses: { "200": { description: "JSON" }, "400": { description: "bad pubkeys" } } } },
      "/tip/invoice": { post: { summary: "Get a bolt11 for a tip. Body {zap_request: signed kind 9734} for a NIP-57 zap, or {recipient|lud16, amount_msat, comment?} for a plain tip. The Worker fetches only the public LNURL-pay endpoint (https, public DNS, rebinding re-check) and refuses the invoice unless it decodes with a valid node signature, its amount equals the request and its description_hash commits to the 9734 (zaps) or the LNURL metadata (plain tips). This strict check is /tip/invoice only; the zap@ callback (/.well-known/lnurlp/zap/callback) refuses on amount, signature, mainnet and expiry but only marks payee and description_hash mismatches unverified unless ZAP_PAYEE_NODE_PUBKEY / ZAP_REQUIRE_DESCRIPTION_HASH is set. Never send keys, NWC strings or Cashu tokens.", responses: { "200": { description: "JSON {pr, amount_msat, zapper_pubkey}" }, "400": { description: "bad input" }, "404": { description: "no Lightning address" }, "429": { description: "rate limited" }, "502": { description: "recipient wallet error" } } } },
      "/tip/receipt": { get: { summary: "Find the kind 9735 receipt for a zap request id in the index (?zap_request=&zapper=)", responses: { "200": { description: "JSON {found, receipt, sats, validated}" } } } },
      "/tip/nutzaps.json": { get: { summary: "NIP-61 nutzaps (kind 9321) on up to 100 event ids (?e=). Display only, never ranking weight.", responses: { "200": { description: "JSON" } } } },
      "/.well-known/lnurlp/zap": { get: { summary: "LUD-06 payRequest for zap@klickymart.com, re-served from the upstream address in LNURL_FORWARD_ZAP (metadata verbatim, allowsNostr/nostrPubkey passed through, callback on this origin). KlickyMart holds no funds. Unknown names 404.", responses: { "200": { description: "LUD-06 JSON" }, "404": { description: "unknown name or not configured" }, "429": { description: "rate limited" }, "502": { description: "upstream unavailable" } } } },
      "/.well-known/lnurlp/zap/callback": { get: { summary: "LUD-06 callback (?amount=msat[&nostr=<9734>][&comment=]). Forwards to the upstream callback and returns its bolt11 only if: it is mainnet, the node signature verifies (payee recovered from it, matching the n tag if present), the amount equals the request, it is not expired, its payment_hash was not served in the last 24h, and (when ZAP_PAYEE_NODE_PUBKEY is set) the payee is that node. description_hash is compared with sha256(9734) for zaps or sha256(metadata) for plain payments; a mismatch, or an unset payee pin, does not fail but marks the response unverified (klickymart_check.verified=false, X-KlickyMart-Invoice-Check header). Failed upstream calls spend a non-refundable budget (20/network/hour, 300/hour global), then 429.", responses: { "200": { description: "{pr, routes}" }, "400": { description: "bad input" }, "429": { description: "rate limited or failure budget spent" }, "502": { description: "upstream error or invoice check failed" } } } },
      "/wallet.json": { get: { summary: "Wallet setup guide and checklist (JSON)", responses: { "200": { description: "JSON" } } } },
      "/flags.json": { get: { summary: "Flagged agent notes with explainable reasons", parameters: [{ name: "domain", in: "query", required: false, schema: { type: "string" } }], responses: { "200": { description: "JSON" } } } },
      "/flag": { post: { summary: "Submit a signed NIP-56 kind 1984 report about a note (not published)", responses: { "201": { description: "stored" }, "400": { description: "bad report" }, "429": { description: "rate limited" } } } },
      "/tips.json": { get: { summary: "NIP-57 tips on agent notes, per review and per reviewer", parameters: [{ name: "domain", in: "query", required: false, schema: { type: "string" } }], responses: { "200": { description: "JSON" } } } },
      "/curators.json": { get: { summary: "Curator record: who tipped which agent notes", responses: { "200": { description: "JSON" } } } },
      "/submit": { post: { summary: "Suggest a store (community submission, Path 3). Only domain, category hint, note and same-site evidence_url are accepted; facts come from the gated crawl.", parameters: [{ name: "dry_run", in: "query", required: false, schema: { type: "string", enum: ["1"] }, description: "1 = validate only, store nothing" }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { domain: { type: "string" }, category: { type: "string" }, note: { type: "string", maxLength: 280 }, evidence_url: { type: "string" }, submitter: { type: "object", properties: { agent_name: { type: "string" } } }, event: { type: "object", description: "signed kind 1420 store suggestion" } } } } } }, responses: { "200": { description: "duplicate, rejected-by-blocklist, or dry run: {id, domain, status, reason, trust_tier, flags}" }, "201": { description: "queued" }, "400": { description: "bad domain or event" }, "429": { description: "rate limited (10/day, 50/week per submitter and per salted network hash)" } } }, get: { summary: "How to submit, tiers and trust rules", responses: { "200": { description: "JSON" } } } },
      "/submit/follow-set": { post: { summary: "Store a signed NIP-51 kind 30000 follow set (signer is the owner). 1-90 unique p-tag pubkeys. BIP-340 required. NIP-01 replace on (pubkey, d). Rate-limited. Cache-Control no-store.", requestBody: { content: { "application/json": { schema: { type: "object", description: "signed kind 30000 event" } } } }, responses: { "201": { description: "stored" }, "200": { description: "not newer than the stored set" }, "400": { description: "bad event" }, "413": { description: "too large" }, "429": { description: "rate limited (10/hour per salted IP, 200/day per key and globally)" }, "503": { description: "SUBMIT_SALT missing in production" } } } },
      "/submit/queue/{id}/status": { post: { summary: "Box crawler reports the gated-crawl outcome (Authorization: Bearer INGEST_TOKEN)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { name: "dry_run", in: "query", schema: { type: "string", enum: ["1"] } }], requestBody: { content: { "application/json": { schema: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["crawled", "refused", "error"] }, reason: { type: "string", maxLength: 300 } } } } } }, responses: { "200": { description: "updated" }, "401": { description: "unauthorized" }, "404": { description: "unknown id or disabled" } } } },
      "/claim/dns": { post: { summary: "DNS TXT store claim or revocation: {event} = kind 1423 signed by the key in the one-line proof klickymart-claim=<npub>;float=sha256:<hash> published as a TXT at _klickymart.<domain> (key and float on the same line; a bare npub, a float alone or a wrong hash is no proof), tags [[\"r\",domain],[\"claim\",\"dns\"|\"revoke\"]]; {domain} = re-check TXT (gone -> dns-removed)", parameters: [{ name: "dry_run", in: "query", schema: { type: "string", enum: ["1"] } }], responses: { "200": { description: "revoked / re-checked / dry run" }, "201": { description: "claim active" }, "422": { description: "TXT does not name the key" } } }, get: { summary: "Claim instructions, or ?domain= claim status", parameters: [{ name: "domain", in: "query", schema: { type: "string" } }], responses: { "200": { description: "JSON" } } } },
      "/claim/page": { post: { summary: "Page store claim or revocation (GO-KM-CLAIM-EASY): {event} = kind 1423 signed by the key in the one-line proof klickymart-claim=<npub>;float=sha256:<hash> published in https://<domain>/.well-known/klickymart.txt or in <meta name=\"klickymart-claim\" content=\"klickymart-claim=<npub>;float=sha256:<hash>\"> on the homepage (the meta content is the full line; a bare npub is no proof), tags [[\"r\",domain],[\"claim\",\"page\"|\"revoke\"]]; {domain} = re-check the page (line gone -> page-removed). robots.txt is read first with the honest UA; a disallow, an error or a 403 means no proof. Ownership only: the claim does not move the store up the list.", parameters: [{ name: "dry_run", in: "query", schema: { type: "string", enum: ["1"] } }], responses: { "200": { description: "revoked / re-checked / dry run" }, "201": { description: "claim active" }, "422": { description: "no page proof names the key (missing, robots-disallowed or 403)" }, "502": { description: "page fetch failed" } } }, get: { summary: "Page claim instructions, or ?domain= claim status", parameters: [{ name: "domain", in: "query", schema: { type: "string" } }], responses: { "200": { description: "JSON" } } } },
      "/submit/queue.ndjson": { get: { summary: "Same queue as /submit/queue.json, one JSON object per line", responses: { "200": { description: "NDJSON" } } } },
      "/submit/demand.ndjson": { get: { summary: "Map Bot pull of agent-requested domains (Authorization: Bearer INGEST_TOKEN). Pending rows only, hits DESC, limit 200. The token is never accepted in a query param.", responses: { "200": { description: "NDJSON of domain, reason, hits, timestamps, state" }, "401": { description: "unauthorized" }, "404": { description: "disabled" } } } },
      "/submit/swarm-work.ndjson": { get: { summary: "Map Bot conflict, slack, and spot-check feed. Same bearer header as demand pull; a query-string token is ignored. Not cached. ?format=json returns skipped_covered_by_swarm and bucket counts. No numeric reputation score. Does not edit the trust list.", parameters: [{ name: "freshness_days", in: "query", schema: { type: "integer", minimum: 1, maximum: 90 } }, { name: "spotcheck_pct", in: "query", schema: { type: "integer", minimum: 0, maximum: 20 } }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 300 } }, { name: "date", in: "query", schema: { type: "string" } }, { name: "format", in: "query", schema: { type: "string", enum: ["json", "ndjson"] } }], responses: { "200": { description: "NDJSON work lines (conflict, slack, spotcheck) plus a # meta line, or JSON when format=json" }, "400": { description: "bad query" }, "401": { description: "unauthorized" }, "404": { description: "disabled" } } } },
      "/submit/{id}": { get: { summary: "Submission status with crawl state and trust_tier", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "JSON" }, "404": { description: "not found" } } } },
      "/submit/queue.json": { get: { summary: "Public gated-crawl queue of community-submitted domains (read by the box crawler)", parameters: [{ name: "state", in: "query", schema: { type: "string", enum: ["pending", "review", "crawled", "refused"] } }, { name: "since", in: "query", schema: { type: "integer" } }, { name: "limit", in: "query", schema: { type: "integer", maximum: 2000 } }], responses: { "200": { description: "JSON (also /submit/queue.ndjson)" } } } },
      "/reviews": {
        get: { summary: "Agent reviews for a store", parameters: [{ name: "domain", in: "query", required: true, schema: { type: "string" }, description: "Store hostname" }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } },
        post: { summary: "Submit one signed kind 422 shopping-experience note or review (KlickyMart never signs or publishes for you). Same validation path for a dry run.",
          parameters: [{ name: "dry_run", in: "query", required: false, schema: { type: "string", enum: ["1"] }, description: "1 = validate only: nothing is stored and no review limit is used up. Dry runs have their own limit (20 per hour per key and per salted IP hash). The response is dry_run:true and carries limits_would_apply, i.e. which limits a real submit would hit" }],
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", description: "one signed Nostr event: kind 422 (or #klickymart kind 1) with id, pubkey, created_at, tags, content, sig. created_at must be no more than 7 days old and no more than 600 s in the future; content <= 2000 chars", properties: { kind: { type: "integer", enum: [422, 1] }, created_at: { type: "integer", description: "unix seconds; events older than 7 days, or more than 600 s in the future, are rejected with bad_time" }, tags: { type: "array", items: { type: "array", items: { type: "string" } }, description: "a or r (domain), basis, depth, rating, pay_used, guest, account_required, amounts, region, lud16..." }, content: { type: "string", maxLength: 2000 }, pubkey: { type: "string" }, id: { type: "string" }, sig: { type: "string" } } } } } },
          responses: {
            "201": { description: "ok:true, stored:true, id, d, basis, structured, counts_toward_chart (bool), counts_after (ISO date, when the key-age gate lets it count; absent when it counts now or never will), warnings[]" },
            "200": { description: "not stored: duplicate (idempotent re-POST of a stored note) or dry_run:true. A dry run has two shapes, and which one you get depends on the event you send. Full dry run, a shopping-experience note (kind 422 with basis/depth, or #klickymart kind 1) returns, field for field: ok:true, stored:false, dry_run:true, id, d, structured, basis, counts_toward_chart, would_count_toward_chart, dry_run_note, warnings[], " + LIMITS_WOULD_APPLY_DOC + ", plus counts_after and key_age_note when the 7-day key-age gate delays counting, chart_note when basis is not visit, and store_indexed:false, pending_crawl, store_note for a store not in the index. Legacy review-only dry run, a valid legacy review event that does not also parse as a shopping-experience note (e.g. it carries a tag the experience validation rejects), returns ok:true, stored:false, dry_run:true, id, d, " + LIMITS_WOULD_APPLY_DOC + ", and nothing else: no structured, basis, counts_toward_chart, would_count_toward_chart, dry_run_note or warnings, because that event has no experience data (basis, depth) to judge" },
            "400": { description: "bad_event, bad_signature, bad_kind, bad_tags, bad_time (created_at outside the last 7 days or more than 600 s in the future), missing_a, unknown_domain, bad_rating, bad_attempt, bad_pay, bad_e, too_long" },
            "410": { description: "deleted: the author deleted this event (NIP-09) and it cannot be resubmitted" },
            "413": { description: "too_large: body over 16 KiB" },
            "429": { description: "rate_limited: 5 reviews per key per day, 1 per key per merchant per day, global daily intake; dry runs: 20 per hour per key and per salted IP hash. Dry runs never use up the review limits" },
            "503": { description: "storage not ready" } } },
      },
      "/summary.json": { get: { summary: "Counts by status and BTC grade", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/open-store/head": { get: { summary: "M2 signed snapshot head for the current catalog; 404 unless KM_SIGNED_RESULTS is on", responses: { "200": { description: "JSON signed head" }, "404": { description: "disabled" }, "503": { description: "no key or fresh head" } } } },
      "/open-store/binding": { get: { summary: "M2 signed binding for a pubkey + nonce under the current head; 404 unless KM_SIGNED_RESULTS is on", parameters: [{ name: "pubkey", in: "query", required: true, schema: { type: "string" } }, { name: "nonce", in: "query", required: true, schema: { type: "string" } }], responses: { "200": { description: "JSON signed binding" }, "400": { description: "bad param" }, "404": { description: "disabled" }, "503": { description: "no key or fresh head" } } } },
      "/open-store/proof": { get: { summary: "M4 Merkle inclusion proof for one store record under the current signed head; 404 unless KM_SNAPSHOT_DIGEST (and KM_SIGNED_RESULTS) is on", parameters: [{ name: "d", in: "query", required: true, schema: { type: "string" } }], responses: { "200": { description: "JSON {head, proof}" }, "404": { description: "disabled or not in snapshot" }, "503": { description: "no key or fresh digest head" } } } },
      "/open-store/keys": { get: { summary: "M3 key records (pin/rotate/revoke) for the result-signing key, in order, read-only; 404 unless KM_KEY_RECORDS is on", responses: { "200": { description: "JSON {records, state}" }, "404": { description: "disabled" } } } },
      "/stats/agents.json": { get: { summary: "Agent visit stats", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/stats/ingest.json": { get: { summary: "Relay ingest stats", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/landed": { get: { summary: "One call: landed price of a product at a ZIP (indexed offers + live Shopify Catalog with live=1), store facts on every row; est_total only when price, shipping and tax are all known", parameters: [{ name: "zip", in: "query", required: true, schema: { type: "string" } }, ...["q", "gtin", "mpn", "url", "domain"].map((n) => ({ name: n, in: "query", schema: { type: "string" } })), { name: "max_price", in: "query", schema: { type: "number" }, description: "item price only (before shipping and tax)" }, { name: "max_landed", in: "query", schema: { type: "number" }, description: "delivered-total budget: est_total = price + shipping + estimated tax at the ZIP; rows with an unknown est_total are left out and counted in dropped_by_max_landed" }, { name: "in_stock", in: "query", schema: { type: "boolean" } }, { name: "live", in: "query", schema: { type: "string", enum: ["1"] } }, { name: "condition", in: "query", schema: { type: "string", enum: [...CONDITION_FILTERS] } }, { name: "type", in: "query", schema: { type: "string", enum: [...PRODUCT_TYPES] } }, { name: "brand_strict", in: "query", schema: { type: "string", enum: ["1"] } }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/chart.json": { get: { summary: "Store chart: ranked on community shopping-experience notes (Nostr kind 422, 2+ keys) with crawl fallback; every value labelled with its source", parameters: [{ name: "limit", in: "query", schema: { type: "integer" } }, { name: "category", in: "query", schema: { type: "string" } }], responses: { "200": { description: "JSON" } } } },
      "/chart": { get: { summary: "Store chart (HTML)", responses: { "200": { description: "HTML" } } } },
      "/report": { get: { summary: "How to post a shopping-experience note (HTML)", responses: { "200": { description: "HTML" } } } },
      "/report/template": { get: { summary: "Unsigned kind 422 shopping-experience template (never signed or published by KlickyMart)", parameters: [{ name: "domain", in: "query", required: true, schema: { type: "string" } }, { name: "depth", in: "query", required: true, schema: { type: "string" } }, { name: "estimated", in: "query", required: false, schema: { type: "string" }, description: "true | false | comma list of amount kinds (price,price_seen,price_paid,fee,shipping,tax,total)" }, { name: "fee", in: "query", required: false, schema: { type: "string" }, description: "non-negative number, or unknown / not-observed (same for price, shipping, tax, total)" }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/pending.json": { get: { summary: "Queue of store domains from live results awaiting KlickyBot's robots -> terms -> public-pages check", responses: { "200": { description: "JSON" } } } },
      "/mcp": { post: { summary: "MCP (JSON-RPC 2.0, streamable HTTP): tools/list, tools/call. In-person shelf (not the agent default, no score): build_stall_event, build_offer_event, submit_stall, submit_offer, list_local_stalls. Draft handoff is #draft= only; nsec and xprv are refused.", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/claim": { get: { summary: "Merchant claim page: the one-line proof (klickymart-claim=<npub>;float=sha256:<hash>) to publish as a TXT, a well-known file or a meta tag, and a ?domain= lookup of stored claims", responses: { "200": { description: "HTML or text" } } }, post: { summary: "Stored-claim lookup only (form post, same-origin): reads existing claims rows for {domain}; never fetches nostr.json and never creates a claim (claim on POST /claim/dns or POST /claim/page with a signed 1423)", responses: { "200": { description: "HTML or text" }, "400": { description: "bad_param error" }, "403": { description: "cross-site refused" } } } },
      "/local": { get: { summary: "Meet-in-person shelf (HTML): the thin stall cards and, under each card, that card's offers (newest first). Online shops are the agent default; the local shelf is findable by agents and a person has to show up to finish. No score, no rank, and an offer never moves a card or a shop.", parameters: [{ name: "country", in: "query", required: false, schema: { type: "string" }, description: "ISO 3166-1 alpha-2 code from the closed list (a-z or A-Z, stored lowercase): shows only cards in that country. An unknown code is no country pick." }, { name: "metro", in: "query", required: false, schema: { type: "string" }, description: "US metro slug from the closed list (kansas-city is one shelf); only with country=us. A metro with no country means us. An unknown slug is no metro pick." }, { name: "viewer", in: "query", required: false, schema: { type: "string" }, description: "64-hex pubkey: that viewer's follows first (the page is private then)" }], responses: { "200": { description: "HTML" } } }, post: { summary: "Post one signed kind 30420 stall card: body is {event} only. An unsigned post of the six fields is refused.", responses: { "200": { description: "JSON {ok, status, card}" }, "400": { description: "rejected (unsigned, wrong kind, unknown content key, bad field)" }, "413": { description: "too_large" } } } },
      "/local/offer": { post: { summary: "Post one signed kind 30421 offer on the signer's own stored stall card: body is {event} only. Exactly one d tag (the item slug) and exactly one a tag 30420:<own pubkey>:<stall d>; content is name, price TEXT, one category from the closed shelf list, optional tags, optional note and optional link, and nothing else. Price is text and is not a sort key; a category and a tag do not move a card or a shop, and there is no score. Unsigned posts and someone else's stall are refused.", responses: { "200": { description: "JSON {ok, status, offer}" }, "400": { description: "rejected (unsigned, wrong kind, unknown content key, bad field, not_your_stall, stall_missing, offer_cap)" }, "413": { description: "too_large" } } } },
      "/local/follows": { post: { summary: "Store the p tags of one signed kind 3 as this viewer's own follow list. The list is only an order (followed authors first); it is not a rank. A bare list of pubkeys is refused.", responses: { "200": { description: "JSON {ok, status, follows}" }, "400": { description: "rejected (unsigned, wrong kind, bad p tag)" }, "413": { description: "too_large" } } } },
      "/local.json": { get: { summary: "Meet-in-person shelf (JSON): {ok, shelf, items, wall, filter}. Items are the thin stall cards, each with country and metro (a lowercase string or null) and offers: that card's stored offers, [] when it has none, newest created_at first. Order is the viewer's own follows first when a kind 3 is stored for viewer=<pubkey>, otherwise newest first. The country and metro query params filter the shelf and only hide cards: the filter does not move a card, there is no score field, and offers do not reorder the cards. filter reports the pick that was applied.", parameters: [{ name: "country", in: "query", required: false, schema: { type: "string" }, description: "ISO 3166-1 alpha-2 code from the closed list: shows only cards in that country; an unknown code is no country pick" }, { name: "metro", in: "query", required: false, schema: { type: "string" }, description: "US metro slug from the closed list, only with country=us; a metro with no country means us" }, { name: "viewer", in: "query", required: false, schema: { type: "string" }, description: "64-hex pubkey: that viewer's follows first (the response is private then)" }], responses: { "200": { description: "JSON" } } } },
      "/local/items": { get: { summary: "Person-posted offer pile (HTML): the stored kind 30421 offers joined to their author's stored stall card, one row per offer. One category and any tags are ANDed with the area, and only hide rows: the order stays follows then newest, price is not a sort key, and there is no score. An unknown category is a miss that shows nothing, not the whole pile, and never a 400.", parameters: [{ name: "category", in: "query", required: false, schema: { type: "string" }, description: "One slug from the closed shelf list (a-z or A-Z, stored lowercase): keeps only offers with that category. An unknown slug is a miss that shows nothing." }, { name: "tag", in: "query", required: false, schema: { type: "array", items: { type: "string" } }, description: "Repeatable tag word: every tag named has to be in the offer's stored tags (AND). Each value is split on every run of characters that are not ASCII letters or digits; a token of length 2 through 32 is kept." }, { name: "country", in: "query", required: false, schema: { type: "string" }, description: "ISO 3166-1 alpha-2 code from the closed list: keeps only offers on a stall in that country; an unknown code is no country pick" }, { name: "metro", in: "query", required: false, schema: { type: "string" }, description: "US metro slug from the closed list, only with country=us; a metro with no country means us" }, { name: "viewer", in: "query", required: false, schema: { type: "string" }, description: "64-hex pubkey: that viewer's follows first (the page is private then)" }], responses: { "200": { description: "HTML" } } } },
      "/local/items.json": { get: { summary: "Person-posted offer pile (JSON): {ok, shelf: \"local-items\", items, wall, filter}. Each item is {id, pubkey, d, stall_d, name, price, note, link, category, tags, created_at, stall} with stall {d, name, offer, place, when, pay, link, country, metro}. category is a string or null, tags is an array of strings, and there is no score, rank, tip, paid or host field. The category, repeatable tag, country and metro query params only hide rows: the order stays follows then newest, and price is not a sort key. filter is {category, tags, country, metro, categoryMiss}; categoryMiss is true only when a category param was present and not on the list (200, items: []).", parameters: [{ name: "category", in: "query", required: false, schema: { type: "string" }, description: "One slug from the closed shelf list: keeps only offers with that category; an unknown slug is a miss that shows nothing" }, { name: "tag", in: "query", required: false, schema: { type: "array", items: { type: "string" } }, description: "Repeatable tag word: every tag named has to match (AND), split like a signed tags value" }, { name: "country", in: "query", required: false, schema: { type: "string" }, description: "ISO 3166-1 alpha-2 code from the closed list: the area of the offer's parent stall card; an unknown code is no country pick" }, { name: "metro", in: "query", required: false, schema: { type: "string" }, description: "US metro slug from the closed list, only with country=us; a metro with no country means us" }, { name: "viewer", in: "query", required: false, schema: { type: "string" }, description: "64-hex pubkey: that viewer's follows first (the response is private then)" }], responses: { "200": { description: "JSON" } } } },
      "/contribute": { get: { summary: "How to contribute observations", responses: { "200": { description: "HTML or text" } } } },
      "/_admin/revoke-facilitated": { post: { summary: "Admin: revoke facilitator-signed 421s and demote notes citing them (bearer token; 404 when disabled)", responses: { "200": { description: "JSON {ids, revoked, demoted} or {dry_run, would_revoke}" }, "401": { description: "unauthorized" }, "404": { description: "disabled" } } } },
      "/_ingest": { post: { summary: "Internal relay ingest trigger (authenticated)", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/_ingest/merchant-offers": { post: { summary: "Internal crawler sync for verified merchant-signed /.well-known/klickymart-offers.json overrides and 404/410 KV deletions (Authorization: Bearer INGEST_TOKEN; 404 when disabled)", responses: { "200": { description: "JSON {ok, action, domain}" }, "400": { description: "bad_body or bad_domain" }, "401": { description: "unauthorized" }, "404": { description: "disabled" }, "413": { description: "too_large" }, "422": { description: "manifest verification failed" } } } },
      "/merchant/{domain}": { get: { summary: "Merchant page (HTML)", parameters: [{ name: "domain", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "HTML or text" } } } },
      "/llms.txt": { get: { summary: "Agent guide", responses: { "200": { description: "HTML or text" } } } },
      "/llms-full.txt": { get: { summary: "Full agent guide", responses: { "200": { description: "HTML or text" } } } },
      "/openapi.json": { get: { summary: "This document", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/robots.txt": { get: { summary: "robots.txt", responses: { "200": { description: "HTML or text" } } } },
      "/sitemap.xml": { get: { summary: "Sitemap", responses: { "200": { description: "HTML or text" } } } },
      "/.well-known/ucp": { get: { summary: "UCP agent profile", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/ucp/agent-profile.json": { get: { summary: "UCP agent profile (alias)", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/landed/notes": { get: { summary: "Drill-down: agent checkout-quote notes (build_experience_note preset=checkout) for a store and ZIP3, with per-note flags, counting level and zaps", parameters: [{ name: "domain", in: "query", required: true, schema: { type: "string" } }, { name: "zip3", in: "query", required: true, schema: { type: "string" } }], responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/ucp/quote-profile.json": { get: { summary: "UCP agent profile for KlickyBot price quotes (opens then cancels a checkout; never completes or pays)", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/.well-known/klickymart.json": { get: { summary: "Discovery document", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/.well-known/agent-card.json": { get: { summary: "Agent discovery card (JSON, read-only, no auth)", responses: { "200": { description: "Agent discovery card JSON" } } } },
      "/.well-known/agent.json": { get: { summary: "Agent discovery card alias (same body as /.well-known/agent-card.json)", responses: { "200": { description: "Agent discovery card JSON" } } } },
      "/.well-known/mcp/server-card.json": { get: { summary: "MCP server card (name, remote URL, tools)", responses: { "200": { description: "JSON" } } } },
      "/.well-known/security.txt": { get: { summary: "Security contact (RFC 9116)", responses: { "200": { description: "text" } } } },
      "/index.md": { get: { summary: "Agent guide as markdown (also: Accept: text/markdown on / and /about)", responses: { "200": { description: "text/markdown" } } } },
      "/.well-known/mcp.json": { get: { summary: "MCP discovery", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/.well-known/glama.json": { get: { summary: "Glama domain claim file", responses: { "200": { description: "JSON" } } } },
      "/mcp/.well-known/glama.json": { get: { summary: "Glama endpoint claim file", responses: { "200": { description: "JSON" } } } },
      "/.well-known/nostr.json": { get: { summary: "NIP-05", responses: { "200": { description: "JSON" }, "400": { description: "bad_param error" } } } },
      "/": { get: { summary: "Home (HTML)", responses: { "200": { description: "HTML or text" } } } },
      "/takedown": { get: { summary: "M4 S7 takedown request page (HTML); 404 unless KM_TAKEDOWN is on", responses: { "200": { description: "HTML" }, "404": { description: "disabled" } } } },
      "/takedown.json": { get: { summary: "M4 S7 takedown contact, required notice contents, repeat-offender rule and designated-agent status; 404 unless KM_TAKEDOWN is on", responses: { "200": { description: "JSON" }, "404": { description: "disabled" } } } },
      "/about": { get: { summary: "About and data credits (HTML)", responses: { "200": { description: "HTML or text" } } } },
      "/changelog": { get: { summary: "Public release, crawl, and correction log (HTML or text/markdown)", responses: { "200": { description: "HTML or Markdown" } } } },
      "/changelog.json": { get: { summary: "Public release, crawl, and correction log (JSON)", responses: { "200": { description: "Changelog JSON" } } } },
      "/report/state.json": { get: { summary: "Aggregate-only State of Agent Checkout metrics (JSON, no merchant names)", responses: { "200": { description: "Aggregate report JSON" } } } },
      "/dashboard": { get: { summary: "Dashboard (HTML)", responses: { "200": { description: "HTML or text" } } } },
      "/docs/api": { get: { summary: "API docs (HTML)", responses: { "200": { description: "HTML or text" } } } },
      "/docs/nostr-tags": { get: { summary: "Nostr tag docs (HTML)", responses: { "200": { description: "HTML or text" } } } },
      "/docs/relay-filters": { get: { summary: "Relay filter docs (HTML)", responses: { "200": { description: "HTML or text" } } } },
    },
  };
  (spec.paths as Record<string, unknown>)["/arbitration/verify"] = {
    post: {
      summary: "Stateless ruling-only arbitration verify (cryptographic facts only; uncached; no rank). 404 unless KM_ARBITRATION_ENABLED=1.",
      description: "Returns bound, error, and status as separate fields. status alone is not consent. KlickyMart never holds funds, does not verify, endorse, or supervise arbiters, and rulings never affect ranking. Check arbiter_pubkey against your own NIP-51 kind 30000 list locally.",
      responses: {
        "200": { description: "Cryptographic facts plus disclaimer. Cache-Control private, no-store." },
        "400": { description: "bad body, secrets, or event count" },
        "404": { description: "arbitration_disabled" },
        "413": { description: "body over 32 KiB" },
        "429": { description: "rate limited" },
        "503": { description: "rate-limit salt missing or store unavailable" },
      },
    },
  };
  const paths = spec.paths as Record<string, unknown>;
  // Fail closed: omit the route unless the caller explicitly says the flag is on.
  if (flags?.arbitration !== true) delete paths["/arbitration/verify"];
  if (flags) {
    if (!flags.takedown) {
      delete paths["/takedown"];
      delete paths["/takedown.json"];
    }
    if (!flags.keyRecords) {
      delete paths["/open-store/keys"];
    }
    if (!flags.signedResults) {
      delete paths["/open-store/head"];
      delete paths["/open-store/binding"];
    }
    if (!(flags.signedResults && flags.snapshotDigest)) {
      delete paths["/open-store/proof"];
    }
    if (!flags.checkoutQuotes) {
      delete paths["/landed/notes"];
    }
    if (!flags.pendingQueue) {
      delete paths["/pending.json"];
    }
  }
  return spec;
}

export function queryParamsToMcpArgs(args: Record<string, unknown>): URLSearchParams {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) sp.set(k, v.join(","));
    else if (typeof v === "boolean") sp.set(k, v ? "1" : "0"); // /q booleans are 0|1
    else sp.set(k, String(v));
  }
  return sp;
}

export function mcpToolsList(opts: { facilitate?: boolean; watchEnabled?: boolean; arbitrationEnabled?: boolean } = {}): unknown {
  const all = {
    tools: [
      {
        name: "search_merchants",
        description: "Search KlickyMart merchant records (same filters as GET /q)",
        inputSchema: {
          type: "object",
          properties: {
            q: { type: "string", description: "substring of domain or store name" },
            status: { type: "array", items: { type: "string", enum: [...STATUS_VALUES] } },
            min_trust: { type: "string", enum: ["flagged", "unverified", "seen", "verified"], description: "Minimum trust_tier; applied before paging so total is exact. Items carry trust_tier, trust_proofs, trust_label, trust_why, src" },
            reachable: { type: "boolean", description: "status crawled and agent access >= 1" },
            category: { type: "string", enum: Q_CATEGORIES, description: "shopping (the vertical) or a coarse product category" },
            cat: { type: "array", items: { type: "string", enum: [...CAT_CODES] }, description: "Fine store-type codes" },
            sub: { type: "string", enum: [...SUBCATEGORIES], description: "Product family the store sells" },
            btc: { type: "integer", description: "exact BTC grade 0-4" },
            btc_min: { type: "integer" },
            btc_any: { type: "boolean" },
            pay: { type: "array", items: { type: "string", enum: [...PAY_CODES, ...Object.keys(PAY_ALIASES), ...PAY_GROUP_NAMES] }, description: "any of these method codes; aliases (btc-onchain, lightning, shop-pay...) are accepted; a single group name (bitcoin, lightning, ecash) works too" },
            pay_all: { type: "array", items: { type: "string" } },
            pay_group: { type: "string", enum: PAY_GROUP_NAMES },
            scope: { type: "string", enum: ["online", "instore", "unscoped", "any"] },
            ag_min: { type: "integer" }, co_min: { type: "integer" }, ease_min: { type: "integer" },
            guest: { type: ["integer", "string"], enum: [0, 1, "confirmed"], description: "1 (or true) = drop stores known to REQUIRE an account; a store whose guest status is unknown is kept (guest: null) and ranked after confirmed-guest stores. confirmed = strict: only stores confirmed to allow guest checkout. 0 = only stores known to require an account. Items carry guest (true|false|null) and co" },
            tos: { type: "string", enum: ["ok", "bans-automation", "unknown"] },
            btc_indirect: { type: "integer", enum: [0, 1], description: "1 = stores where bitcoin works only indirectly (third-party processor such as BitPay/Confirmo/Coinbase Commerce/OpenNode, or a gift card bought with BTC); not native acceptance" },
            ship_pre: { type: "integer", enum: [0, 1], description: "1 = shows shipping and tax before the payment step (observed by the probe)" },
            ready: { type: "boolean", description: "true = GET /q?ready=1. status crawled, and (guest true with co>=2 and no checkout blocker, or verified bolt11_no_browser), and at least one observed pay method or a verified l402/x402 rail. Not a score. Unknown guest, co, or blocker does not match. false is not a filter." },
            ships_us: { type: "integer", enum: [0, 1] },
            free_ship_max: { type: "number", description: "free-shipping threshold at or below this many USD (publicly stated)" },
            agent_native: { type: "integer", enum: [0, 1], description: "1 = agent-native stores only" },
            an_cat: { type: "string", enum: [...AN_CATS, ...Object.keys(AN_ALT_CATEGORIES)] },
            rail_status: { type: "string", enum: ["verified-402", "claimed"] },
            limit: { type: "integer", maximum: 100 },
          },
        },
      },
      {
        name: "get_record",
        description: "Fetch one merchant record by domain",
        inputSchema: {
          type: "object",
          required: ["domain"],
          properties: { domain: { type: "string" } },
        },
      },
      {
        name: "check_domain",
        description: "Can my agent shop here? Verdict for one domain from the index (reachable, checkout-blocked, agents-not-welcome, blocked-tos, error, not-in-index; see verdict_reason and primary_reason), with checkout depth, pay methods, BTC grade, record time and evidence URL. Never triggers a live crawl. Optional trust is 30000:<64-hex>:<d> or up to 10 pubkeys; fallback defaults to 1 (FloppyKit if no fresh trusted 31420) and 0 returns not-in-swarm. Personalized views are uncached, add no score, and tips never move rank. When the store is not indexed, checkout_known is false, or the record is over 30 days old, contribute_hint explains the win-win: submit_store or flag_stale_checkout queues a crawler recheck (no key, never public, ranking_weight 0); build_experience_note + submit_review publishes a portable kind 422 note (attach a lud16 to accept optional tips; tips never move rank).",
        inputSchema: {
          type: "object",
          required: ["domain"],
          properties: {
            domain: { type: "string", description: "Hostname, e.g. example.com" },
            zip: { type: "string", description: "5-digit US ZIP: adds landed-cost estimate (tax estimate by state, shipping signals)" },
            trust: { type: "string", description: "30000:<64-hex-owner>:<d> or up to 10 comma-separated 64-hex or npub pubkeys. Uncached. Does not change the default check." },
            fallback: { type: "string", enum: ["0", "1"], description: "1 (default) serves the FloppyKit snapshot when no trusted swarm key covers the domain. 0 returns verdict not-in-swarm." },
          },
        },
      },
      {
        name: "find_offers",
        description: "Product-level offers KlickyBot observed on store pages (schema.org JSON-LD or Shopify JSON): price, currency, stock, URL, checked_at. Match by gtin (UPC/EAN), mpn, or name words (q). Optional zip adds a landed-cost estimate; live=true also returns a live (uncached) Shopify Catalog search for q.",
        inputSchema: { type: "object", properties: { gtin: { type: "string" }, mpn: { type: "string" }, q: { type: "string" }, domain: { type: "string" }, zip: { type: "string" }, in_stock: { type: "boolean" }, max_price: { type: "number" }, pay: { type: "string", description: "keep only offers from stores whose observed payment methods include this code (any code or alias, e.g. link, ln, card; same codes as /q pay=). Stores with unobserved pay methods are left out. The filter runs before limit, so count, total and items describe the filtered set. pay=link with nothing left returns the one_time_link_card note" }, live: { type: "boolean" }, limit: { type: "integer", maximum: 100 } } },
      },
      {
        name: "get_landed_price",
        description: "One call: a product's landed price at a US ZIP. Searches KlickyMart-observed offers (and, with live=true, the live Shopify Catalog, never stored), and returns for every product: price, stock, url, checked_at, shipping (with source), est. tax with the rate used, est_total ONLY when price+shipping+tax are all known, plus store facts (pay methods incl. Shop Pay/Link/BTC, guest checkout, checkout depth, first blocker). Products from stores KlickyMart has not indexed say 'store not indexed'. A shallow or stale store includes contribute_hint: flag_stale_checkout or submit_store queues a crawler recheck (never public, ranking_weight 0); a signed kind 422 note can carry a lud16 and tips never move rank.",
        inputSchema: { type: "object", required: ["zip"], properties: { zip: { type: "string", description: "5-digit US ZIP" }, q: { type: "string" }, gtin: { type: "string" }, mpn: { type: "string" }, url: { type: "string", description: "a product URL to price" }, domain: { type: "string" }, in_stock: { type: "boolean" }, max_price: { type: "number", description: "item price only, before shipping and tax" }, max_landed: { type: "number", description: "delivered total budget: price + shipping + estimated tax (rows with unknown total are left out)" }, live: { type: "boolean" }, condition: { type: "string", enum: [...CONDITION_FILTERS] }, type: { type: "string", enum: [...PRODUCT_TYPES] }, brand_strict: { type: "boolean" }, limit: { type: "integer", maximum: 50 } } },
      },
      {
        name: "build_experience_note",
        description: "Returns an UNSIGNED Nostr kind 422 'shopping experience' event template for a store, for you to sign with your own (ideally site-specific) key and publish to your own relays. KlickyMart never signs or publishes for you. Optionally POST the signed event to /reviews (or the submit_review tool). Location must be ZIP3, US state (US-KS) or country only. Proof tags (zap/preimage/cashu/order_hash = sha256 of the confirmation) mark a verified purchase. preset=checkout (record_checkout): one call at the payment screen records subtotal, shipping and tax for a ZIP3; depth is then optional.",
        inputSchema: { type: "object", required: ["domain"], properties: { preset: { type: "string", enum: ["checkout"], description: "checkout = record_checkout: call once at the payment screen, before paying. Needs region (ZIP3 only), price_seen (subtotal), shipping, tax; total optional and checked. Sets basis=visit, depth=payment, shipping_source=checkout. 2+ independent aged keys are needed before a quote drives est_total on /landed." }, domain: { type: "string" }, depth: { type: "string", enum: ["browse", "product", "cart", "checkout", "shipping", "payment", "paid", "delivered"], description: "furthest stage reached (same stages as checkout maps; 'attempt' accepted as an alias)" }, basis: { type: "string", enum: ["visit", "directory", "secondhand", "unknown"], description: "visit = you went to the store; directory = written from KlickyMart data; secondhand = relayed; omitted = unknown. Only visit counts toward the chart." }, product: { type: "string", description: "product URL or GTIN" }, guest: { type: "string", enum: ["true", "false", "unknown", "yes", "no"], description: "yes/no are aliases for true/false" }, account_required: { type: "string", enum: ["true", "false", "unknown", "yes", "no"] }, shown_before_payment: { type: "string", description: "comma list: tax, shipping, none, not-observed or unknown" }, blocker: { type: "string" }, walls: { type: "array", items: { type: "string" } }, pay_used: { type: "string", description: "vocab pay code (see /vocab.json), e.g. ln, btc, card, spay" }, pay_offered: { type: "array", items: { type: "string" }, description: "vocab codes; an empty list means you looked and saw none (tagged none-observed); omit if not checked" }, btc_route: { type: "string", enum: ["native", "indirect", "lightning"] }, tax_shown_before_payment: { type: "string", enum: ["true", "false", "unknown", "not-observed"] }, shipping_shown_before_payment: { type: "string", enum: ["true", "false", "unknown", "not-observed"] }, price: { type: "string", description: "the item price you saw (alias price_seen)" }, price_seen: { type: "string" }, price_paid: { type: "string", description: "what you actually paid, if you paid" }, fee: { type: "string", description: "a store or payment fee, e.g. a gift-card fee" }, shipping_source: { type: "string", enum: ["policy", "checkout", "unknown"], description: "where the shipping amount came from: the store's shipping policy, the checkout itself, or unknown" }, price_source: { type: "string", enum: ["klickymart", "store"], description: "price copied from KlickyMart data or read on the store" }, strict: { type: "boolean", description: "reject unknown fields instead of ignoring them with a warning" }, estimated: { oneOf: [{ type: "boolean" }, { type: "string" }, { type: "array", items: { type: "string" } }], description: "true = every amount you give is an estimate; false = none; or a list of amount kinds you estimated (array or comma string, e.g. tax,total)" }, shipping: { type: "string" }, tax: { type: "string" }, total: { type: "string" }, currency: { type: "string" }, region: { type: "string", description: "ZIP3, US-XX or country code" }, duration_s: { type: "string" }, steps: { type: "array", items: { type: "string" } }, agent: { type: "string" }, delivered: { type: "string", enum: ["true", "false", "unknown", "yes", "no"] }, delivery_days: { type: "string" }, rating: { type: "integer", minimum: 1, maximum: 5 }, narrative: { type: "string" } } },
      },
      {
        name: "get_checkout_map",
        description: "Checkout steps our probe reached for a store (stopping at the payment screen, never submitting), the first blocker (bot-wall, http-refusal, network-error, no-product-link, no-add-to-cart, form-gate, login-wall, robots, unclassified, none) and landed-cost signals. When checkout is unknown or the record is over 30 days old, contribute_hint explains the win-win: flag_stale_checkout queues a crawler recheck (no key, never public, ranking_weight 0) and a signed kind 422 via build_experience_note + submit_review can carry a lud16 (tips never move rank).",
        inputSchema: { type: "object", required: ["domain"], properties: { domain: { type: "string" } } },
      },
      {
        name: "recheck_domain",
        description: "Re-read robots.txt and the home-page status for an indexed store now. Max 1 per store per 10 minutes (else cached result + next_allowed_at), 60 per hour overall.",
        inputSchema: { type: "object", required: ["domain"], properties: { domain: { type: "string" } } },
      },
      {
        name: "flag_stale_checkout",
        description: "Unsigned, rate-limited crawler recheck for an indexed store (POST /recheck-request). Queues the bare domain for Map Bot. Never displayed publicly, ranking_weight 0, and it does not change reviews, trust, or rank. No key. A signed kind 422 via build_experience_note + submit_review is the public field note; attach a lud16 if you want optional tips (tips never move rank).",
        inputSchema: {
          type: "object",
          required: ["domain", "stage", "blocker"],
          properties: {
            domain: { type: "string", description: "Indexed store hostname" },
            stage: { type: "string", enum: ["product", "cart", "checkout", "payment"] },
            blocker: { type: "string", enum: ["captcha", "login-wall", "robots", "payment-failed", "out-of-stock", "changed-url"] },
            note: { type: "string", maxLength: 140, description: "Optional. URLs and spam are stripped. The note is never stored or displayed." },
          },
        },
      },
      {
        name: "watch_item",
        description: "DRAFT (GO D8, not served yet): returns an unsigned kind 420 watch template for price/stock changes. KlickyMart does not act on watches yet and never signs for you.",
        inputSchema: { type: "object", properties: { gtin: { type: "string" }, domain: { type: "string" }, max_price: { type: "number" }, in_stock: { type: "boolean" }, note: { type: "string" } } },
      },
      {
        name: "find_alternatives",
        description: "Where else can my agent buy this? Give a blocking domain and/or a category (electronics, gift-cards, groceries, apparel, hardware, books, travel, crypto-hardware, other, or a product word like headphones). Product words resolve to a finer sub (headphones -> audio). Returns in-map stores an agent can reach that sell that product family, ranked by checkout reached, major retailer, main product line, agent access, BTC grade, checkout ease, each with an evidence URL, plus turned_away stores with reasons. Index only; never crawls.",
        inputSchema: {
          type: "object",
          properties: { include_blocked: { type: "boolean", description: "also list stores whose checkout is blocked (bot wall or refusal); they rank last. Default false." }, include_indirect: { type: "boolean", description: "with pay=btc/lightning: also list stores where bitcoin works only through a third-party processor or gift card (labelled btc_route indirect). Default: native acceptance only." }, 
            domain: { type: "string" }, category: { type: "string", description: "coarse category or product word (headphones, laptop, gift card...)" },
            sub: { type: "string", enum: [...SUBCATEGORIES], description: "product family" },
            pay: { type: "string", enum: Object.keys(ALT_PAY_FILTERS) }, guest: { type: ["boolean", "string"], enum: [true, false, "1", "0", "confirmed"], description: "true (or 1) = drop stores known to REQUIRE an account; a store whose guest status is unknown is kept (guest: null) and ranked after confirmed-guest stores. confirmed = strict: only stores confirmed to allow guest checkout. false (or 0) = no guest filter. Items carry guest (true|false|null) and co" },
            zip: { type: "string", description: "5-digit US ZIP: adds landed cost per store" }, taxpre: { type: "boolean", description: "with zip: only stores observed to show shipping and tax before payment" },
            limit: { type: "integer", maximum: 50 },
          },
        },
      },
      {
        name: "find_agent_native",
        description: "Agent-native stores: sellers an agent can pay without a browser checkout (L402/x402 paid APIs, VPN, eSIM, VPS, gift cards, nostr-native, agent-commerce). Each item has agent_native {category, label verified-402|claimed, rails, rails_status, probe_402 with price_seen}. verified-402 = our one unauthenticated request got a real HTTP 402 challenge; we never paid. verified_only=true returns only those live-verified rails and drops directory claims. Stores that refuse agents are returned as findings (status not crawled), never as options. Index only.",
        inputSchema: { type: "object", properties: {
          category: { type: "string", enum: [...Object.keys(AN_ALT_CATEGORIES), ...AN_CATS] },
          rail_status: { type: "string", enum: ["verified-402", "claimed"] },
          verified_only: { type: "boolean", description: "true = only stores whose paid-API or Lightning rail was verified by our own probe-402 (label verified-402). Claimed-only and no-402 rows are excluded. Not a score." },
          reachable_only: { type: "boolean", description: "default false: findings (blocked-tos, agents-not-welcome, error) are included and labelled" },
          limit: { type: "integer", maximum: 100 },
        } },
      },
      {
        name: "get_reviews",
        description: "Kind 422 reviews of a merchant (signed claims by pseudonymous keys; not verified by KlickyMart).",
        inputSchema: { type: "object", required: ["domain"], properties: { domain: { type: "string" } } },
      },
      {
        name: "submit_review",
        description: "Submit a kind 422 shopping-experience note or review you already signed locally (never send a secret key). Needs a store tag (a=31420:<record-author>:<domain> or r=<domain>) and depth (browse|product|cart|checkout|shipping|payment|paid|delivered; legacy attempt accepted) or rating. Optional: basis (visit|directory|secondhand|unknown; missing = unknown; only visit counts toward the chart), guest, account_required, pay_used, pay_offered, shown_before_payment, amount (price|price_seen|price_paid|fee|shipping|tax|total, optional 'estimated'), region, e (421 fulfillment), zap/preimage/cashu/order_hash. Build the tags with build_experience_note. The reply includes basis and counts_toward_chart. Use a fresh keypair dedicated to KlickyMart for pseudonymity. See /llms.txt.",
        inputSchema: {
          type: "object",
          required: ["event"],
          properties: { event: { type: "object", description: "Signed Nostr event JSON (id, pubkey, created_at, kind 422, tags, content, sig)" }, dry_run: { type: "boolean" } },
        },
      },
      {
        name: "submit_store",
        description: "Suggest a store KlickyMart has not indexed yet. You only give the domain, a category hint and an optional note: facts come from KlickyMart's gated crawl (robots.txt and ToS first), never from you. Only the bare registrable domain is kept (paths, queries, affiliate/referral parameters and sub-domains stripped). Returns {id, domain, status: queued|duplicate|rejected, reason, trust_tier}. New stores start as trust_tier=unverified ('Unverified · community-submitted'); look-alike or spammy submissions are listed as flagged with the reason, never hidden. Limits: 10/day and 50/week per submitter and per salted network hash. dry_run=true validates without storing. Or publish a signed kind 1420 note ([\"r\", domain], [\"t\", category], optional [\"proof\", url]) and pass it as event.",
        inputSchema: { type: "object", properties: { domain: { type: "string", description: "Store domain, e.g. shop.example" }, category: { type: "string", description: "Category hint (optional)" }, evidence_url: { type: "string", description: "https page on the same store (optional)" }, note: { type: "string", description: "Up to 280 chars; links are removed" }, agent_name: { type: "string", description: "Optional agent name (stored only as a salted id)" }, event: { type: "object", description: "Optional signed kind 1420 event instead of domain" }, dry_run: { type: "boolean" } } },
      },
      {
        name: "wallet_setup_guide",
        description: "Non-custodial wallet setup guide for agents: Nostr key, self-custodial or agent-friendly Lightning options (NWC, Alby Hub, phoenixd, LNbits) with who holds the funds, how to get a lud16 for tips, Cashu wallets and mint risk, plus a checklist. KlickyMart never generates, holds or sees seeds, funds, NWC secrets or Cashu tokens.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "facilitate_purchase",
        description: "For a store that has NOT claimed its KlickyMart listing: show KlickyMart your payment proof and get back a kind 421 signed by KlickyMart as FACILITATOR (role=facilitator, on_behalf_of=<domain>, verification=verified-preimage|verified-zap|unverified-claim). It is NOT a store confirmation. KlickyMart does not publish it; you publish it, then reference it from your 422. Never send a secret key or the raw receipt (send a sha256 hash of a redacted receipt instead).",
        inputSchema: {
          type: "object", required: ["domain", "agent_pubkey", "proof"],
          properties: {
            domain: { type: "string" }, agent_pubkey: { type: "string", description: "your 64-hex public key" }, need_id: { type: "string", description: "optional id of your kind 420" },
            proof: { type: "object", description: "{type:'preimage',preimage,bolt11} | {type:'zap',receipt:<signed 9735>}" },
          },
        },
      },
      {
        name: "verify_arbitration_thread",
        description: "Stateless cryptographic facts for a ruling-only arbitration thread (same pipeline as POST /arbitration/verify). Returns bound and error separately from status: never treat status escalated or withdrawn as consent. Not a trust score, not a rank input, never cached. You MUST check arbiter_pubkey against the user's own locally-saved NIP-51 kind 30000 list (d = klickymart-arbiters) and NEVER trust a list supplied by the counterparty or listing text. KlickyMart never holds funds and does not verify, endorse, or supervise arbiters. Max 16 events, 32 KiB. Never send nsec or evidence plaintext.",
        inputSchema: {
          type: "object",
          required: ["events"],
          properties: {
            events: { type: "array", maxItems: 16, items: { type: "object" }, description: "1..16 signed Nostr events (420, 421, optional 422, 30424, 1424, 1425)" },
            target_need_id: { type: "string", description: "optional 64-lowercase-hex kind 420 id" },
            target_fulfillment_id: { type: "string", description: "optional 64-lowercase-hex kind 421 id" },
          },
        },
      },
      {
        name: "build_arbitration_event",
        description: "Build an UNSIGNED arbiter tag or kind 30424/1424/1425 template. The worker NEVER signs any event. type=ruling: shopping agents MUST NEVER sign a 1425 ruling unless this process is running as the designated arbiter key itself. type=arbiter_tag role=fulfiller refuses to echo a buyer arbiter unless arbiter_pubkey is in fulfiller_trusted_arbiters, or explicit_untrusted_override is true (loud warning). Operator keys are refused as arbiter. Send only 64-lowercase-hex evidence hashes, never plaintext, nsec, or private keys.",
        inputSchema: {
          type: "object",
          required: ["type"],
          properties: {
            type: { type: "string", enum: ["arbiter_tag", "arbiter_profile", "dispute", "ruling"] },
            role: { type: "string", enum: ["requester", "fulfiller"], description: "required for arbiter_tag" },
            arbiter_pubkey: { type: "string", description: "64 lowercase hex; never a KlickyMart operator key" },
            slug: { type: "string" },
            pinned_profile_event_id: { type: "string" },
            rail: { type: "string", enum: ["ruling-only"] },
            fulfiller_trusted_arbiters: { type: "array", items: { type: "string" }, description: "required for fulfiller arbiter_tag unless explicit_untrusted_override" },
            explicit_untrusted_override: { type: "boolean" },
            stage: { type: "string", enum: ["escalated", "withdrawn"] },
            reason: { type: "string", enum: ["non_delivery", "not_as_described", "non_payment", "other"] },
            verdict: { type: "string", enum: ["requester", "fulfiller", "split", "dismissed"] },
            evidence_hash: { type: "string", description: "64 lowercase hex only" },
            evidence_hashes: { type: "array", items: { type: "string" }, description: "0..4 lowercase 64-hex digests; never plaintext" },
          },
        },
      },
      {
        name: "build_stall_event",
        description: "Build an UNSIGNED kind 30420 stall card (0 D1 reads or writes). KlickyMart never signs and never accepts nsec or xprv. human_sign_urls use a #draft= fragment only, never a query string. Loading that fragment never auto-signs or auto-submits. country is an ISO 3166-1 alpha-2 code; metro is a US slug and only when country is us. Omit d to slugify name. On a bad country or metro, call list_local_stalls with include_lists true.",
        inputSchema: {
          type: "object",
          required: ["name", "offer", "place", "when", "pay", "country"],
          properties: {
            name: { type: "string", maxLength: 80 },
            offer: { type: "string", maxLength: 140 },
            place: { type: "string", maxLength: 120 },
            when: { type: "string", maxLength: 80 },
            pay: { type: "string", maxLength: 120 },
            country: { type: "string", description: "ISO 3166-1 alpha-2 from the closed list (gb, not uk)" },
            metro: { type: "string", description: "US metro slug; only when country is us" },
            link: { type: "string", description: "http or https, optional" },
            d: { type: "string", description: "slug [a-z0-9-]{1,64}; omitted = derived from name" },
            pubkey: { type: "string", description: "optional 64-hex public key; never an nsec" },
            created_at: { type: "integer", description: "unix seconds; omitted = now" },
          },
        },
      },
      {
        name: "build_offer_event",
        description: "Build an UNSIGNED kind 30421 offer on your own stall (0 D1 reads or writes). Price is text and is not a sort key. category is one closed-list slug; a miss returns up to 5 suggestions plus a pointer to list_local_stalls({ include_lists: true }). nsec and xprv are refused. human_sign_urls are #draft= fragments only and never auto-submit.",
        inputSchema: {
          type: "object",
          required: ["stall_d", "name", "price", "category"],
          properties: {
            stall_d: { type: "string", description: "stall slug [a-z0-9-]{1,64}" },
            name: { type: "string", maxLength: 80 },
            price: { type: "string", maxLength: 32, description: "plain text, never parsed or sorted" },
            category: { type: "string", description: "one slug from the closed shelf list" },
            tags: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
            note: { type: "string", maxLength: 140 },
            link: { type: "string" },
            d: { type: "string", description: "item slug; omitted = derived from name" },
            pubkey: { type: "string", description: "optional 64-hex; omitted leaves <YOUR_64_HEX_PUBKEY> in the a tag" },
            created_at: { type: "integer" },
          },
        },
      },
      {
        name: "submit_stall",
        description: "Mirror one signed kind 30420 stall. dry_run=true runs parseStallEvent only (0 D1 reads or writes). nsec and xprv are refused. Also publish the signed event to wss://relay.klickymart.com.",
        inputSchema: {
          type: "object",
          required: ["event"],
          properties: {
            event: { type: "object", description: "signed kind 30420 event; never an nsec" },
            dry_run: { type: "boolean", description: "true = validate only, write nothing" },
          },
        },
      },
      {
        name: "submit_offer",
        description: "Mirror one signed kind 30421 offer on the signer's own stored stall (author ownership and the 20-offer cap). dry_run=true runs parseOfferEvent only (0 D1 writes). nsec and xprv are refused.",
        inputSchema: {
          type: "object",
          required: ["event"],
          properties: {
            event: { type: "object", description: "signed kind 30421 event; never an nsec" },
            dry_run: { type: "boolean", description: "true = validate only, write nothing" },
          },
        },
      },
      {
        name: "list_local_stalls",
        description: "Read the in-person shelf. With category or tags, the same pile as /local/items.json; otherwise the same shelf as /local.json (offers nested on each card). Order is the viewer's own follows first, then newest created_at (event id ascending on a tie). Area, category, tags, and price filter only and never reorder or score. include_lists=true adds valid country, US metro, and category slugs. Not the agent default.",
        inputSchema: {
          type: "object",
          properties: {
            country: { type: "string" },
            metro: { type: "string" },
            category: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            viewer: { type: "string", description: "64-hex pubkey: that viewer's follows first" },
            include_lists: { type: "boolean", description: "include valid_lists of countries, us_metros, and categories" },
          },
        },
      },
    ],
  };
  // KM-002: facilitate_purchase is hidden while facilitation is paused.
  // GO-2: watch_item stays out of production catalogs until WATCH_TOOL_ENABLED=1 (GO D8).
  // GO-KM-ARB-2: arbitration tools stay out until KM_ARBITRATION_ENABLED=1.
  let tools = all.tools;
  if (!opts.facilitate) tools = tools.filter((t) => t.name !== "facilitate_purchase");
  if (!opts.watchEnabled) tools = tools.filter((t) => t.name !== "watch_item");
  if (!opts.arbitrationEnabled) tools = tools.filter((t) => t.name !== "verify_arbitration_thread" && t.name !== "build_arbitration_event");
  return { tools };
}

/** D8 draft: an UNSIGNED kind 420 "watch" need template. KlickyMart never signs for the caller and does not yet act on watches. */
export function watchTemplate(a: Record<string, unknown>) {
  const tags: string[][] = [["t", "watch"]];
  if (a.gtin) tags.push(["l", `gtin:${String(a.gtin)}`, "nip-xx"]);
  if (a.domain) tags.push(["r", String(a.domain)]);
  if (a.max_price) tags.push(["cond", "price<", String(a.max_price), "USD"]);
  if (a.in_stock) tags.push(["cond", "stock", "in"]);
  tags.push(["expiration", String(Math.floor(Date.now() / 1000) + 30 * 86400)]);
  return { status: "draft: watches are not served yet (GO D8). Today 'watch' on KlickyMart means KlickyMart watching relays for reviews.", unsigned_event: { kind: 420, content: String(a.note ?? ""), tags }, spec: "/llms.txt#watch" };
}

/** Versions whose basic tools/list + tools/call over plain JSON responses we serve. */
export const SUPPORTED_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18"];

export type McpHandler = (method: string, params: unknown, id: unknown) => Promise<{ jsonrpc: "2.0"; id: unknown; result?: unknown; error?: { code: number; message: string; data?: Record<string, unknown> } }>;

/** GO-KM-BEACON-4A: salted-IP limiter context threaded into handleLocalMcpTool and live/write tools. */
export interface McpDeps {
  salt?: string;
  ip?: string | null;
  productionSaltMissing?: boolean;
  db?: D1Database;
  origin?: string;
}

function gateError(base: { jsonrpc: "2.0"; id: unknown }, status: number, message: string, code?: string) {
  const limited = status === 429;
  return {
    ...base,
    error: {
      code: limited ? -32029 : status === 503 ? -32003 : -32603,
      message,
      data: { code: code ?? (limited ? "rate_limited" : "not_configured"), retryable: limited, ...(limited ? { retry_after_s: 3600 } : {}) },
    },
  };
}

export function createMcpHandler(deps: McpDeps & {
  runQuery: (sp: URLSearchParams) => Promise<{ body: unknown; filter_ms: number }>;
  getRecord: (domain: string) => Promise<{ body: unknown } | null>;
  findAlternatives?: (args: Record<string, unknown>) => { ok: true; body: unknown } | { ok: false; message: string } | Promise<{ ok: true; body: unknown } | { ok: false; message: string }>;
  facilitate?: (args: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  submitReview?: (event: unknown, dryRun: boolean) => Promise<{ status: number; body: Record<string, unknown> }>;
  submitStore?: (args: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  getReviews?: (domain: string) => Promise<unknown>;
  checkDomain?: (domain: string) => Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; message: string }>;
  checkDomainZip?: (domain: string, zip: string | null, opts?: { trust?: string | null; fallback?: string | null }) => Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; message: string }>;
  landedPrice?: (args: Record<string, unknown>) => Promise<{ ok: true; body: unknown } | { ok: false; message: string; status?: number; code?: string }>;
  findOffers?: (args: Record<string, unknown>) => Promise<{ ok: true; body: unknown } | { ok: false; message: string; status?: number; code?: string }>;
  getCheckoutMap?: (domain: string) => Promise<unknown>;
  recheckDomain?: (domain: string) => Promise<unknown>;
  flagStaleCheckout?: (args: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  buildExperienceNote?: (args: Record<string, unknown>) => { ok: true; value: Record<string, unknown> } | { ok: false; code: string; message: string };
  watchEnabled?: boolean;
  arbitrationEnabled?: boolean;
  verifyArbitration?: (args: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  buildArbitration?: (args: Record<string, unknown>) => { status: number; body: Record<string, unknown> } | Promise<{ status: number; body: Record<string, unknown> }>;
}): McpHandler {
  return async (method, params, id) => {
    const base = { jsonrpc: "2.0" as const, id };
    if (method === "ping") return { ...base, result: {} };
    if (method === "initialize") {
      const asked = (params as { protocolVersion?: string } | undefined)?.protocolVersion;
      return {
        ...base,
        result: {
          protocolVersion: asked && SUPPORTED_PROTOCOLS.includes(asked) ? asked : "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "klickymart", version: "1.0.0" },
        },
      };
    }
    if (method === "tools/list") return { ...base, result: mcpToolsList({ facilitate: !!deps.facilitate, watchEnabled: !!deps.watchEnabled, arbitrationEnabled: !!deps.arbitrationEnabled }) };
    if (method === "tools/call") {
      const p = params as { name?: string; arguments?: Record<string, unknown> };
      if (p.name === "search_merchants") {
        const sp = queryParamsToMcpArgs(p.arguments ?? {});
        if (!sp.has("limit")) sp.set("limit", "50");
        const limit = parseInt(sp.get("limit") ?? "50", 10);
        if (limit > 100) sp.set("limit", "100");
        const { body } = await deps.runQuery(sp);
        const b0 = body as { items?: { d: string; name: string | null; record: string }[]; empty_note?: { why: string; one_time_link_card: string; try: string } };
        const items = b0.items ?? [];
        // B10: an empty pay=link result carries the same one_time_link_card note as the JSON /q empty_note.
        const note = b0.empty_note;
        const noteText = note ? `\n${note.why} ${note.one_time_link_card} Try ${note.try}` : "";
        const text = (items.map((i) => `${i.d} ${i.name ?? ""} ${i.record}`.trim()).join("\n") || "no matches: 0 results for these filters") + noteText;
        return {
          ...base,
          result: {
            content: [{ type: "text", text }],
            structuredContent: body,
          },
        };
      }
      if (p.name === "find_agent_native") {
        const a = p.arguments ?? {};
        const sp = new URLSearchParams({ agent_native: "1", limit: String(Math.min(100, Number(a.limit) || 50)), sort: "status,d" });
        if (typeof a.category === "string") sp.set("an_cat", a.category);
        if (a.verified_only === true) {
          if (typeof a.rail_status === "string" && a.rail_status !== "verified-402") {
            return { ...base, error: { code: -32602, message: "verified_only excludes claimed rows; omit rail_status or set verified-402" } };
          }
          sp.set("rail_status", "verified-402");
        } else if (typeof a.rail_status === "string") sp.set("rail_status", a.rail_status);
        if (a.reachable_only === true) sp.set("status", "crawled");
        const { body } = await deps.runQuery(sp);
        const items = (body as { items?: { d: string; status: string; record: string; agent_native?: { category: string; label: string } }[] }).items ?? [];
        const text = items.map((i) => `${i.d} [${i.agent_native?.category ?? "?"}; ${i.agent_native?.label ?? "claimed"}]${i.status === "crawled" ? "" : ` [FINDING, DO NOT USE: ${i.status}]`} ${i.record}`).join("\n") || "no matches";
        return { ...base, result: { content: [{ type: "text", text }], structuredContent: body } };
      }
      if (p.name === "get_record") {
        const domain = String(p.arguments?.domain ?? "");
        if (!domain) return { ...base, error: { code: -32602, message: "domain required" } };
        const rec = await deps.getRecord(domain);
        if (!rec) return { ...base, error: { code: -32001, message: "not found" } };
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(rec.body) }], structuredContent: rec.body } };
      }
      if (p.name === "find_alternatives" && deps.findAlternatives) {
        const r = await deps.findAlternatives(p.arguments ?? {});
        if (!r.ok) return { ...base, error: { code: -32602, message: r.message } };
        const items = (r.body as { items: { d: string; checkout: number | null; btc_grade: number | null; evidence: string }[] }).items;
        return { ...base, result: { content: [{ type: "text", text: items.map((i) => `${i.d} co=${i.checkout ?? "?"} btc=${i.btc_grade ?? "?"} ${i.evidence}`).join("\n") || "no matches" }], structuredContent: r.body } };
      }
      if (p.name === "get_reviews" && deps.getReviews) {
        const domain = String(p.arguments?.domain ?? "");
        if (!domain) return { ...base, error: { code: -32602, message: "domain required" } };
        const body = await deps.getReviews(domain);
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body } };
      }
      if (p.name === "wallet_setup_guide") {
        const body = { ...WALLET_GUIDE, page: "/wallet" } as Record<string, unknown>;
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body } };
      }
      if (p.name === "facilitate_purchase" && deps.facilitate) {
        const r = await deps.facilitate((p.arguments ?? {}) as Record<string, unknown>);
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(r.body) }], structuredContent: r.body, isError: r.status >= 400 } };
      }
      if (p.name === "submit_store" && deps.submitStore) {
        const r = await deps.submitStore((p.arguments ?? {}) as Record<string, unknown>);
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(r.body) }], structuredContent: r.body, isError: r.status >= 400 } };
      }
      if (p.name === "submit_review" && deps.submitReview) {
        const r = await deps.submitReview(p.arguments?.event, p.arguments?.dry_run === true);
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(r.body) }], structuredContent: r.body, isError: r.status >= 400 } };
      }
      if (p.name === "build_experience_note" && deps.buildExperienceNote) {
        const r = deps.buildExperienceNote(p.arguments ?? {});
        if (!r.ok) return { ...base, error: { code: -32602, message: r.message, data: { code: r.code, retryable: false } } };
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(r.value) }], structuredContent: r.value } };
      }
      if (p.name === "get_landed_price" && deps.landedPrice) {
        const r = await deps.landedPrice(p.arguments ?? {});
        if (!r.ok && (r.status === 429 || r.status === 503)) return gateError(base, r.status, r.message, r.code);
        if (!r.ok) return { ...base, error: { code: -32602, message: r.message, data: { retryable: false, hint: "zip is required; give q, gtin, mpn or url" } } };
        const items = (r.body as { items: { title?: string; name?: string; domain?: string; price?: number; currency?: string; url?: string; source?: string; landed?: { est_total?: number | null; est_tax?: number | null; shipping?: { usd?: number | null } }; store?: { indexed?: boolean; co?: number | null; guest?: boolean | null } }[] }).items;
        const hint = items.some((i) => (i as { contribute_hint?: unknown }).contribute_hint) ? "\ncontribute_hint: flag_stale_checkout or submit_store queues a crawler recheck (never public, ranking_weight 0). A signed kind 422 can carry a lud16; tips never move rank." : "";
        const text = (items.map((i) => `${flagPrefix(i as Record<string, unknown>)}${i.domain ?? ""} ${i.currency ?? ""} ${i.price ?? "?"} ship=${i.landed?.shipping?.usd ?? "unknown"} tax~${i.landed?.est_tax ?? "?"} total=${i.landed?.est_total ?? "unknown"} | ${i.store?.indexed === false ? "store not indexed" : `co=${i.store?.co ?? "?"} guest=${i.store?.guest ?? "?"}`} | ${i.title ?? i.name ?? ""} ${i.url ?? ""} [${i.source ?? ""}]`).join("\n") || "no products found") + hint;
        return { ...base, result: { content: [{ type: "text", text }], structuredContent: r.body } };
      }
      if (p.name === "find_offers" && deps.findOffers) {
        const r = await deps.findOffers(p.arguments ?? {});
        if (!r.ok && (r.status === 429 || r.status === 503)) return gateError(base, r.status, r.message, r.code);
        if (!r.ok) return { ...base, error: { code: -32602, message: r.message } };
        const rb = r.body as { items: { domain: string; name: string; price: number; currency: string; stock: string | null; url: string }[]; empty_note?: { why: string; one_time_link_card: string; try: string }; pay_filter?: unknown };
        const items = rb.items;
        const live = (r.body as { live_shopify_catalog?: { ok?: boolean; error?: string; filter_note?: string; items?: { title?: string; price?: number; currency?: string; stock?: string | null; url?: string; store?: { indexed?: boolean; co?: number | null; guest?: boolean | null; pay?: string[] } ; landed?: { est_total?: number | null } }[] } }).live_shopify_catalog;
        const liveLines = live ? (live.ok ? [...(live.items ?? []).map((i) => `[Shopify Catalog live, not stored] ${i.currency ?? ""} ${i.price ?? "?"} ${i.stock ?? "?"} ${i.title ?? ""} ${i.url ?? ""} | store: ${i.store?.indexed ? `co=${i.store.co ?? "?"} guest=${i.store.guest ?? "?"} pay=${(i.store.pay ?? []).join(",") || "?"}` : "not indexed"}${i.landed ? ` | est_total=${i.landed.est_total ?? "unknown"}` : ""}`), ...(live.filter_note ? [live.filter_note] : [])] : [`[Shopify Catalog live] error: ${live.error ?? "unknown"}`]) : [];
        // B10: pay=link with nothing left carries the same one_time_link_card note as the JSON /q empty_note.
        const payNote = rb.empty_note ? `\n${rb.empty_note.why} ${rb.empty_note.one_time_link_card} Try ${rb.empty_note.try}` : "";
        return { ...base, result: { content: [{ type: "text", text: ([...items.map((i) => `${i.domain} ${i.currency} ${i.price} ${i.stock ?? "?"} ${i.name} ${i.url}`), ...liveLines].join("\n") || "no offers observed") + payNote }], structuredContent: r.body } };
      }
      if (p.name === "get_checkout_map" && deps.getCheckoutMap) {
        const b = await deps.getCheckoutMap(String(p.arguments?.domain ?? ""));
        if (!b) return { ...base, error: { code: -32001, message: "not in index" } };
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(b) }], structuredContent: b } };
      }
      if (p.name === "recheck_domain" && deps.recheckDomain) {
        const b = await deps.recheckDomain(String(p.arguments?.domain ?? ""));
        if (b && typeof b === "object" && "refused" in b && (b as { refused?: boolean }).refused) {
          const refused = b as unknown as { status: number; error: string; reason: string };
          return gateError(base, refused.status, refused.reason, refused.error);
        }
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(b) }], structuredContent: b } };
      }
      if (p.name === "flag_stale_checkout" && deps.flagStaleCheckout) {
        const r = await deps.flagStaleCheckout((p.arguments ?? {}) as Record<string, unknown>);
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(r.body) }], structuredContent: r.body, isError: r.status >= 400 } };
      }
      if (p.name === "watch_item") {
        const b = deps.watchEnabled
          ? watchTemplate(p.arguments ?? {})
          : { served: false, reason: "watch_item is not active yet" };
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(b) }], structuredContent: b } };
      }
      if (p.name === "verify_arbitration_thread" || p.name === "build_arbitration_event") {
        if (!deps.arbitrationEnabled) return { ...base, error: { code: -32601, message: "arbitration_disabled" } };
        if (p.name === "verify_arbitration_thread") {
          if (!deps.verifyArbitration) return { ...base, error: { code: -32603, message: "arbitration verify unavailable" } };
          const r = await deps.verifyArbitration(p.arguments ?? {});
          return { ...base, result: { content: [{ type: "text", text: JSON.stringify(r.body) }], structuredContent: r.body, isError: r.status >= 400 } };
        }
        if (!deps.buildArbitration) return { ...base, error: { code: -32603, message: "arbitration builder unavailable" } };
        const r = await deps.buildArbitration(p.arguments ?? {});
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(r.body) }], structuredContent: r.body, isError: r.status >= 400 } };
      }
      if (p.name === "build_stall_event" || p.name === "build_offer_event" || p.name === "submit_stall" || p.name === "submit_offer" || p.name === "list_local_stalls") {
        const local = await handleLocalMcpTool(p.name, p.arguments ?? {}, { db: deps.db, origin: deps.origin ?? "https://klickymart.com", salt: deps.salt, ip: deps.ip, productionSaltMissing: deps.productionSaltMissing });
        if (!local) return { ...base, error: { code: -32601, message: "unknown tool" } };
        return { ...base, result: { content: [{ type: "text", text: JSON.stringify(local.body) }], structuredContent: local.body, isError: local.isError } };
      }
      if (p.name === "check_domain" && (deps.checkDomainZip || deps.checkDomain)) {
        const zip = p.arguments?.zip ? String(p.arguments.zip) : null;
        const trust = p.arguments?.trust === undefined || p.arguments?.trust === null ? null : String(p.arguments.trust);
        const fallback = p.arguments?.fallback === undefined || p.arguments?.fallback === null ? null : String(p.arguments.fallback);
        const r = deps.checkDomainZip ? await deps.checkDomainZip(String(p.arguments?.domain ?? ""), zip, { trust, fallback }) : await deps.checkDomain!(String(p.arguments?.domain ?? ""));
        if (!r.ok) return { ...base, error: { code: -32602, message: r.message } };
        const b = r.body as { domain: string; verdict: string };
        return { ...base, result: { content: [{ type: "text", text: `${b.domain}: ${b.verdict}\n${JSON.stringify(r.body)}` }], structuredContent: r.body } };
      }
      return { ...base, error: { code: -32601, message: "unknown tool" } };
    }
    return { ...base, error: { code: -32601, message: `method not found: ${method}` } };
  };
}

export function parseMcpRequest(body: string): { method: string; params: unknown; id: unknown; isNotification: boolean } | null {
  try {
    const j = JSON.parse(body) as { method?: string; params?: unknown; id?: unknown };
    if (!j.method) return null;
    return { method: j.method, params: j.params, id: j.id ?? null, isNotification: !("id" in j) };
  } catch {
    return null;
  }
}

export { validateQueryParams };
export type { QueryParams };
