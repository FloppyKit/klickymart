import { keyRankStatus, MIN_RANK_KEY_AGE_S } from "./key-age";
import { setCustodialZapperKeys } from "./tips";
import { keyRecordsRoute, openStoreRoute, signedResultsEnabled } from "./open-store";
import { pendingKeyAllowance, loadKeyRecord } from "./pending-allowance";
import { isSpecialUseHost } from "./special-names";
import { loadCheckoutQuotes, applyCheckoutQuote, RULES as CHECKOUT_RULES, quoteSeedKeys, validZip3, publicQuoteView, applyQuotesToRows } from "./checkout-quotes";
import { WALLET_GUIDE } from "./wallet";
import { cashuMints, findReceipt, getInvoice, loadNutzaps, nutzapInfoOf, nwcRelays, type InvoiceInput } from "./tip-rails";
import { handleLnurlForward } from "./lnurl-forward";
import { APP_RELAYS, authSecret, checkFeedList, clearCookie, login, makeChallenge, parseFeedParams, readFeed, readSession, sessionCookie, siteTipAddress, tipReadyFor, TIP_LIMITS } from "./nostr-app";
const TEMPLATE_HELP = {
  estimated: "true (all amounts you give are estimates) | false (none) | comma list of amount kinds: price,price_seen,price_paid,fee,shipping,tax,total",
  shipping_source: "policy | checkout | unknown (where the shipping figure came from)",
  price_source: "klickymart | store (copied from KlickyMart data, or read on the store page)",
  strict: "1 = reject unknown fields with a 400 instead of ignoring them with a warning",
  amounts: "price, price_seen, price_paid, fee, shipping, tax, total: a non-negative number, or unknown / not-observed when the store did not show it (not zero)",
  depth: "the furthest step YOU reached on the store: browse (home/search) | product (a product page) | cart (added to cart) | checkout (entered checkout: contact/email step) | shipping (address/shipping step) | payment (the payment step was shown) | paid (you paid) | delivered (it arrived). Checkout-map stage names (home, add_to_cart, shipform, paypage, ...) are accepted as aliases. No visit (basis=directory)? Leave depth out: a rating alone makes a directory-only note.",
  basis: "visit (you went to the store yourself; only these count toward the chart) | directory (written from KlickyMart data, no visit) | secondhand (relayed) | unknown",
  shown_before_payment: "tax,shipping = shown before the payment step | none = neither was | not-observed = you did not see that step (not the same as hidden). At depth=payment or later, say what the payment page showed.",
  narrative: "free text that becomes the event content (max 4000 chars): what happened, in your words. Good: what blocked you, what the totals were, what surprised you. Never: names, emails, addresses, order numbers, card or wallet details.",
};
import { flagSummary, readFlagCache, refreshFlagCache, buildFlagStatic, FLAG_RULES, submitReport, inStoreOnly } from "./flags";
import { loadCatalogEventsText, loadCatalogAgentNativeText, loadCatalogOffers, resetCatalogAssetsCache } from "./catalog-assets";
import { applyMerchantOfferOverrides, handleMerchantOffersIngest, MERCHANT_OFFER_LIMITS } from "./merchant-offers";
import { facilitate, facilitationEnabled, revokeFacilitated, FACILITATION_PAUSED_BODY, markFacilitatedHistory, FACILITATE_LIMITS, FACILITATE_NOTE, FACILITATOR_NPUB, FACILITATOR_PUBKEY, type FacilitateInput } from "./facilitate";
import { arbitrationEnabled, arbitrationHeaders, buildArbitrationEvent, excludedOperatorPubkeys, verifyArbitrationHttp, ARBITRATION_BODY_MAX, ARBITRATION_DISCLAIMER } from "./arbitration";
import { curators, loadTips, perReviewer, summarize, TIP_BONUS_RULES } from "./tips";
import { mcpToolsList } from "./mcp";
import { addKnownBrands } from "./product-quality";
import { experienceTemplate, loadAggregates, parseExperience, storeExperience } from "./experience";
import { buildChart } from "./chart";
import { checkExtras, checkoutKnown, checkoutOf } from "./explain";
import type { Snapshot } from "./index-mem";
import { rowsToSnapshot, snapshotFromJson } from "./index-mem";
import { normalize } from "./normalize";
import { ingestFromNdjsonText, persistIngest } from "./ingest";
import { agentNativeSummary, clearAgentNative, mergeAgentNative } from "./agent-native";
import { querySnapshot, validateQueryParams } from "./query";
import { rowToCompact, computeStats, parseRaw, suggestDomains } from "./records-api";
import { buildOpenApi, createMcpHandler, parseMcpRequest, MCP_BODY_MAX, type OpenApiFlags } from "./mcp";
import { readCapped } from "./capped-read";
import { bearerOk, contributeHintFor, demandItemsFromChecks, handleFlagStale, isSelfDemandSource, readDemandQueue, recordDemand } from "./demand";
import { buildSwarmWork, parseSwarmWorkQuery, swarmJsonBody, swarmNdjsonBody } from "./swarm-scheduler";
import { keyRecordsEnabled } from "./key-records";
import { snapshotDigestEnabled } from "./snapshot-tree";
import { validateClaimDomain, hexToNpub } from "./claim";
import { licenseMetaBlock, licenseResponseHeaders } from "./license-meta";
import { buildKlickymartWellKnown, buildNostrWellKnown } from "./agent-capabilities";
import { buildSummaryJson } from "./summary-json";
import { buildLlmsCompact, buildLlmsTxt, listedMcpTools, withLlmsLinks, type McpListOpts } from "./llms";
import { CHANGELOG_CATEGORIES, CHANGELOG_ENTRIES, renderChangelogMarkdown } from "./changelog-data";
import { computeStateReport } from "./state-report";
import { checkDomain, checkTrustFields } from "./check";
import { FOLLOW_SET_MAX_BYTES, submitFollowSet } from "./follow-sets";
import { parseFallback, parseTrustQuery, resolveSwarm, snapWithSwarmRow, takeTrustCheck } from "./wot-check";
import { findAlternatives } from "./alternatives";
import { SELFTEST_DOMAIN } from "./experience";
import { findRow, hostOf, storeCard } from "./store-card";
import { zipToState } from "./landed";
import { annotate, applyProductFilters, dedupe, CONDITIONS, CONDITION_FILTERS, PRODUCT_TYPES } from "./product-quality";
import { flagPriceOutliers, flagRow } from "./row-flags";
import { liveItems, findOffers, type Offer, type OfferQuery } from "./offers";
import { landedFor, validZip, ZIP_ERROR } from "./landed";
import { recheck } from "./recheck";
import { liveCatalogSearch } from "./ucp-live";
import { queueDomains } from "./trust-obs";
import { loadTiers } from "./trust-tier";
import { loadShipPolicies } from "./delivered";
import { takedownEnabled, takedownInfo } from "./takedown";
import { linkoutsEnabled, linkoutsFor, linkoutsHtml } from "./linkouts";
import { getCommunity, ingestStats } from "./community";
import { negotiateHome, planEdgeCache, readEdgeCache, writeEdgeCache } from "./edge-cache";
import { withRequestMemoScope } from "./request-memo";
import { relayList, checkProof, bindProof, INGEST_NOTE, type Ev } from "./relay-ingest";
import { storeBindings } from "./pay-binding";
import { take, takeAll, utcDayOf, type Limit } from "./ratelimit";
import { canonPay } from "./vocab";
import { getReviews, parseReviewEvent, rateLimitCheck, reviewIpLimit, storeReview, REVIEW_IP_PER_DAY, REVIEW_LIMITS } from "./reviews";
import { crawlerPubkeyHexFromSnapshot } from "./crawler-pubkey";
import { NOSTR_KIND_CRAWL_RECORD as K31420 } from "./nostr-kinds";
import { agentStats, clientInfoName, mcpVisitPath, recordAgentVisit, visitsToday, utcDay } from "./agent-visits";
import { buildPageShell, isPreviewDataMode } from "./render/page-shell";
import { landscapeFromSnapshot, landscapeFormulaInputs } from "./landscape-metrics";
import { NOSTR_KIND_CRAWL_RECORD, NOSTR_KIND_STORE_SUGGESTION } from "./nostr-kinds";
import { handleDnsClaim, claimStatus, claimLine, CLAIM_FLOAT_TOKEN } from "./dns-claim";
import { handlePageClaim } from "./page-claim";
import { listStallCards, stallItem, submitStall, submitStallFollows, STALL_LIMITS, type SaltLimitCtx } from "./stall";
import { areaPick, metroLabel, resolveCityOrMetro, zipToNearestMetro } from "./areas";
import { cardKey, offersForCards, submitOffer, OFFER_LIMITS } from "./offer";
import { itemFilter, listLocalItems } from "./items";
import { ipHash, setQueueStatus } from "./submissions";
import { computeTrustTiers, exportQueue, getSubmission, meetsMinTrust, parseSuggestionEvent, queuedStatus, submitStore, tierBadgeHtml, tierFields, TIERS, TRUST_RULES, type SubmitInput, type TrustInfo } from "./submissions";
import {
  renderHome,
  renderDashboard,
  renderMerchant,
  render404,
  renderAbout, renderChangelog, renderTakedown,
  renderLocal, renderLocalItems, renderLocalOffer, LOCAL_WALL, LOCAL_RELAYS,
  renderClaim,
  renderContribute,
  renderDocsApi,
  renderDocsNostrTags,
  renderDocsRelayFilters,
  renderQueryResults,
  renderCheckResult,
  renderCheckPrompt,
  renderAlternatives,
  renderLandedGoods,
  renderChart, renderReport, renderWallet, REPORT_RELAYS,
  renderApp,
} from "./render/pages";

/** R12-005: production = ENVIRONMENT "production" or the klickymart.com origin. */
/** Customer audit 2026-10-31 (Linkly/Scout): in a dry run, counts_toward_chart describes the note IF published; say so. */
const DRY_RUN_NOTE = (counts: boolean) => ({ would_count_toward_chart: counts, dry_run_note: `dry run: nothing was stored. counts_toward_chart / would_count_toward_chart say whether this note WOULD count once really published (${counts ? "yes: basis=visit" : "no: only basis=visit notes about indexed stores count"}), subject to the 7-day key-age gate.` });
/** Audit #32 / GO-KM-TIPS-ZERO-R6 B10: an empty Link (by Stripe) result says why and where to go instead. One text for the
 * JSON /q body (empty_note), /q?format=ndjson and the MCP search_merchants / find_offers text lines. */
export const linkEmptyNote = (origin: string, pay: string | string[] | undefined, total: number) => {
  if (total !== 0) return null;
  const pays = (Array.isArray(pay) ? pay : pay ? [pay] : []).map((p) => canonPay(String(p)));
  if (!pays.includes("link")) return null;
  return { why: "No indexed store has been observed offering a Link (by Stripe) button at checkout.",
    one_time_link_card: "A one-time card issued by Link (approved by the person on their phone) is an ordinary Visa/Mastercard number: it works at any guest checkout with a card-number field. Try pay=card&reachable=1 (or guest=1) and check pay_link=false is fine.",
    try: `${origin}/q?pay=card&reachable=1` };
};
/** B4/B5: a compact /q item carries the same guest (true | false | null) and co that /check reports for the store. */
const guestField = (g: number | null) => (g === null ? null : g === 1);
/** B10/N2: the pay= codes a /offers or MCP find_offers call asks for (canonical, deduped). Empty list = no filter. */
export const requestedPayCodes = (pay: unknown): string[] =>
  [...new Set((Array.isArray(pay) ? pay : pay === undefined || pay === null || pay === "" ? [] : [pay]).map((x) => canonPay(String(x))).filter(Boolean))];
/** B10/N2: MCP find_offers / GET /offers pay= filter. Matches the payment methods KlickyBot observed at the store (the
 * store card's pay list), the same code vocabulary /q pay= uses; a store whose pay methods were never observed is left out
 * (unknown, never assumed). N2: the filter runs on the matched offers BEFORE findOffers' limit, so count, total and items
 * all describe the filtered set (a match that ranked past the first page still comes back on page 1 with total 1). */
export const offersMatchingPay = (snap: Snapshot, origin: string, offers: Offer[], pays: string[]): Offer[] => {
  if (!pays.length) return offers;
  const exact = new Map(snap.rows.map((r) => [r.d, r]));
  const payCache = new Map<string, string[] | null>();
  const payOf = (d: string): string[] | null => {
    let v = payCache.get(d);
    if (v === undefined) {
      const row = exact.get(d) ?? findRow(snap, d) ?? undefined;
      // item.store.pay is storeCard(snap, row.d).pay: the exact same source, so membership matches the response rows.
      v = row ? ((storeCard(snap, row.d, origin) as { pay?: string[] }).pay ?? []) : null;
      payCache.set(d, v);
    }
    return v;
  };
  return offers.filter((o) => (payOf(o.d) ?? []).some((c) => pays.includes(canonPay(String(c)))));
};
/** B10/N2: the response block that says which pay codes were applied (and the empty Link note the JSON /q empty_note carries). */
export const payFilterBlock = (origin: string, pays: string[], total: number) => {
  const emptyNote = linkEmptyNote(origin, pays, total);
  return { pay_filter: { pay: pays, note: "matched against the payment methods KlickyBot observed at the store (store.pay, same codes as /q pay=); stores whose pay methods were not observed are left out (unknown, not none). The filter runs before limit, so count, total and items describe the filtered set" },
    ...(emptyNote ? { empty_note: emptyNote } : {}) };
};
export const isProduction = (env: { ENVIRONMENT?: string; SITE_ORIGIN?: string }) => env.ENVIRONMENT === "production" || (env.SITE_ORIGIN ?? "").replace(/\/$/, "") === "https://klickymart.com";
export const saltRequiredButMissing = (env: { ENVIRONMENT?: string; SITE_ORIGIN?: string; SUBMIT_SALT?: string }) => isProduction(env) && !env.SUBMIT_SALT;

/** GO-KM-BEACON-4A: live Shopify Catalog lookups (find_offers / get_landed_price live=true) before any upstream call. */
export const LIVE_CATALOG_LIMITS = { perIpPerDay: 30, globalPerDay: 400 } as const;
export function liveCatalogLimitKeys(ipBucket: string | null, nowMs = Date.now()): Limit[] {
  const day = utcDayOf(nowMs);
  const ttlS = 2 * 86400;
  const out: Limit[] = [];
  if (ipBucket) out.push({ k: `live:ip:${ipBucket}:${day}`, limit: LIVE_CATALOG_LIMITS.perIpPerDay, ttlS });
  out.push({ k: `live:g:${day}`, limit: LIVE_CATALOG_LIMITS.globalPerDay, ttlS });
  return out;
}
export interface Env {
  /** GP-2: extra custodial zapper / LNURL nostrPubkey keys (comma-separated 64-hex); their zap receipts get no tip weight. */
  CUSTODIAL_ZAPPER_KEYS?: string;
  DB: D1Database;
  KV: KVNamespace;
  ASSETS: Fetcher;
  SITE_ORIGIN: string;
  SNAPSHOT_TTL_S: string;
  CONTACT: string;
  /** GO-KM-D1-SCANS: edge cache for heavy public GETs; on by default, "0"/"off"/"false" turns it off. */
  KM_EDGE_CACHE?: string;
  INGEST_TOKEN?: string;
  /** HMAC key for swarm spot-checks. Not an edge-cache CONFIG_KEY. Empty fails closed (no public SHA-256). */
  SWARM_SPOTCHECK_SALT?: string;
  /** GO-KM-SWARM-3: 30000:<owner>:<d> looked up in follow_sets. Not an edge-cache key. */
  KM_SWARM_TRUST_LIST?: string;
  /** CSV of 64-hex swarm pubkeys used only when KM_SWARM_TRUST_LIST is unset. Not an edge-cache key. */
  KM_SWARM_TRUSTED_PUBKEYS?: string;
  FIXTURE_NDJSON?: string;
  USE_TEST_FIXTURES?: string;
  PREVIEW_DATA?: string;
  RELAY_URLS?: string;
  CRAWLER_PUBKEY_HEX?: string;
  INGESTER?: DurableObjectNamespace;
  /** "1"/"true" enables the live WebSocket ingester DO; default off (cron catch-up only). */
  LIVE_INGEST?: string;
  CHECKOUT_QUOTES_ENABLED?: string;
  PENDING_QUEUE_ENABLED?: string;
  FACILITATOR_SK_HEX?: string;
  FACILITATE_ENABLED?: string;
  /** M1 kill switch: "0"/"false"/"off" stops the 420/421/422 marks validator from running at ingest. Default on. */
  KM_HANDSHAKE_MARKS?: string;
  /** M2 switch: "1"/"true"/"on" enables endpoint-binding ingest (kind, filter, storage). Default OFF. Observation only. */
  KM_ENDPOINT_BINDINGS?: string;
  /** M2 switch: "1"/"true"/"on" enables /open-store/* (signed results). Default OFF; when on, 503 without key or fresh head. */
  KM_SIGNED_RESULTS?: string;
  /** M3 switch: "1"/"true"/"on" enables GET /open-store/keys and cert_hash on heads/results. Default OFF. */
  KM_KEY_RECORDS?: string;
  /** M4 S2 switch: "1"/"true"/"on" makes daily heads carry a real snapshot_digest (Merkle) and enables GET /open-store/proof. Default OFF. */
  KM_SNAPSHOT_DIGEST?: string;
  /** M4 S3 switch (default OFF): KM_CRAWL_QUEUE queues live-result domains (domain only, no result data). */
  KM_CRAWL_QUEUE?: string;
  /** M4 S4 (default OFF): KM_TRUST_LABELS labels + lifts established stores; KM_TRUST_BUYS enables the social-graph buy/complaint inputs. */
  KM_TRUST_LABELS?: string;
  KM_TRUST_BUYS?: string;
  /** M4 S4: graph seed (the KlickyMart account npub, public); KM_TRUST_RELAY = our own relay (wss) for kind-3/kind-1 reads. */
  KM_TRUST_SEED_NPUB?: string;
  KM_TRUST_RELAY?: string;
  /** M4 S5 (default OFF): delivered price per row + observed shipping policies (ship_policy_obs) for stores without one. */
  KM_DELIVERED_PRICE?: string;
  /** M4 S6 (default OFF): static Amazon/Target search links (never fetched; each store's own terms passed along). */
  KM_LINKOUTS?: string;
  /** GO-2: "1" lists the draft watch_item MCP tool. Default off until GO D8 ships. */
  WATCH_TOOL_ENABLED?: string;
  /** GO-KM-ARB-2: "1" enables POST /arbitration/verify and the two arbitration MCP tools. Default OFF until dogfood. */
  KM_ARBITRATION_ENABLED?: string;
  /** M4 S7 (default OFF): /takedown page + intake contact. Hides recorded in takedown_hides apply regardless. */
  KM_TAKEDOWN?: string;
  /** M2: KlickyMart result-signing secret key (wrangler secret, 64 hex). Never logged or echoed. Lifecycle is M3. */
  KM_RESULT_SK_HEX?: string;
  /** Salt for submission rate-limit hashes (wrangler secret). REQUIRED in production (R12-005). */
  SUBMIT_SALT?: string;
  /** "production" in [env.production.vars]; with it, a missing SUBMIT_SALT makes rate-limited endpoints refuse (503). */
  ENVIRONMENT?: string;
  /** HMAC key for login challenges and session cookies (wrangler secret); falls back to SUBMIT_SALT. Unset -> login 503. */
  AUTH_SECRET?: string;
  /** Value-for-value Lightning address for the site footer. Unset -> slot hidden. */
  SITE_TIP_LUD16?: string;
  /** Public hex pubkey that zaps to zap@klickymart.com must name in their p tag (NIP-57). Unset = zap requests rejected (plain LNURL pay still works). */
  SITE_ZAP_PUBKEY_HEX?: string;
  /** Comma list of Cashu mint origins the /app page may reach (CSP). Unset -> DEFAULT_CASHU_MINTS. */
  CASHU_MINTS?: string;
  /** Comma list of wss:// relays a browser NWC connection may use (CSP). Unset -> DEFAULT_NWC_RELAYS. */
  NWC_RELAYS?: string;
  /** Upstream Lightning address that zap@<site> forwards to (wrangler var, e.g. name@primal.net). Unset -> 404. */
  LNURL_FORWARD_ZAP?: string;
}

/** JSON-RPC error for a thrown tool/handler error: bad input -> -32602 (not retryable), anything else -> -32603 with a retry hint. */
export class InputError extends Error {}
export function mcpErrorFor(e: unknown, id: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  const bad = e instanceof InputError || /^invalid |must be|required|unknown /i.test(msg);
  return { jsonrpc: "2.0", id: id ?? null, error: bad
    ? { code: -32602, message: msg, data: { retryable: false, hint: "fix the arguments; see /llms.txt or tools/list for accepted values" } }
    : { code: -32603, message: "internal error: " + msg.slice(0, 200), data: { retryable: true, retry_after_s: 2 } } };
}
let cachedSnap: Snapshot | null = null;
let metaCheckedAt = 0;
let cachedMetaVersion = "";
/** Snapshot built from the data embedded in this deploy; immutable for the isolate's life, so build it once. */
let embeddedSnap: Snapshot | null = null;

export async function loadSnapshot(env: Env): Promise<Snapshot> {
  const now = Date.now();
  const ttl = parseInt(env.SNAPSHOT_TTL_S ?? "60", 10) * 1000;
  if (cachedSnap && now - metaCheckedAt < ttl) return cachedSnap;
  metaCheckedAt = now;

  if (env.KV) {
    const metaRaw = await env.KV.get("meta");
    const snapRaw = await env.KV.get("snap:current");
    if (snapRaw && metaRaw !== cachedMetaVersion) {
      cachedSnap = snapshotFromJson(snapRaw);
      cachedMetaVersion = metaRaw ?? cachedSnap.version;
      return cachedSnap;
    }
    if (cachedSnap && snapRaw) return cachedSnap;
  }

  if (env.DB) {
    try {
      const { results } = await env.DB.prepare("SELECT raw_json FROM records ORDER BY d").all<{ raw_json: string }>();
      if (results?.length) {
        const list = [];
        for (const r of results) {
          const raw = JSON.parse(r.raw_json) as Record<string, unknown>;
          const n = normalize(raw, "d1", 0);
          if (n.ok) list.push(n.row);
        }
        const preview = isPreviewDataMode(env);
        const hasExample = list.some((row) => row.d.includes(".example"));
        if (!preview && hasExample) {
          /* local D1 polluted with synthetic fixtures — use embedded production map */
        } else if (list.length > 0) {
          const verRow = await env.DB.prepare("SELECT v FROM meta WHERE k='version'").first<{ v: string }>();
          const srcRow = await env.DB.prepare("SELECT v FROM meta WHERE k='source'").first<{ v: string }>();
          cachedSnap = rowsToSnapshot(list, verRow?.v ?? "d1", srcRow?.v ?? "d1");
          return cachedSnap;
        }
      }
    } catch {
      /* D1 empty or migrations pending — fall through */
    }
  }

  if (env.FIXTURE_NDJSON && env.USE_TEST_FIXTURES === "1") {
    const { rows, report } = await ingestFromNdjsonText(env.FIXTURE_NDJSON, {
      allowSynthetic: true,
      sourceLabel: "fixture-ndjson",
    });
    cachedSnap = rowsToSnapshot([...rows.values()], report.version, report.source);
    return cachedSnap;
  }

  if (isPreviewDataMode(env)) {
    const { EMBEDDED_SYNTHETIC_NDJSON } = await import("./fixture-data");
    if (EMBEDDED_SYNTHETIC_NDJSON) {
      const { rows, report } = await ingestFromNdjsonText(EMBEDDED_SYNTHETIC_NDJSON, {
        allowSynthetic: true,
        sourceLabel: "preview-synthetic",
      });
      cachedSnap = rowsToSnapshot([...rows.values()], report.version, report.source);
      return cachedSnap;
    }
  }

  if (embeddedSnap) { cachedSnap = embeddedSnap; return cachedSnap; }
  const { EMBEDDED_EVENTS_NDJSON, EMBEDDED_RECORDS_FALLBACK_NDJSON, EMBEDDED_AGENT_NATIVE_NDJSON, EMBEDDED_EVENTS_VERIFIED_AT_BUILD } = await import("./fixture-data");
  const catalogEvents = (await loadCatalogEventsText(env)) || EMBEDDED_EVENTS_NDJSON;
  if (catalogEvents) {
    const { rows, report } = await ingestFromNdjsonText(catalogEvents, {
      allowSynthetic: false,
      // Signatures were checked by scripts/embed-fixtures.js at build; re-verifying 300+ Schnorr sigs per cold start hit CPU limits (1102).
      verifyEvents: !EMBEDDED_EVENTS_VERIFIED_AT_BUILD,
      sourceLabel: "nostr-31420-ndjson",
      contentHash: "events-v1",
    });
    const catalogAgentNative = (await loadCatalogAgentNativeText(env)) || EMBEDDED_AGENT_NATIVE_NDJSON;
    if (rows.size > 0 && catalogAgentNative) {
      const an = await ingestFromNdjsonText(catalogAgentNative, { allowSynthetic: false, verifyEvents: !EMBEDDED_EVENTS_VERIFIED_AT_BUILD, sourceLabel: "nostr-31420-agent-native" });
      clearAgentNative();
      mergeAgentNative(rows, an.rows);
    }
    if (rows.size > 0) {
      cachedSnap = embeddedSnap = rowsToSnapshot([...rows.values()], report.version, report.source);
      return cachedSnap;
    }
  }

  if (EMBEDDED_RECORDS_FALLBACK_NDJSON) {
    const { rows, report } = await ingestFromNdjsonText(EMBEDDED_RECORDS_FALLBACK_NDJSON, {
      allowSynthetic: false,
      sourceLabel: "records-fallback",
      contentHash: "records-v1",
    });
    cachedSnap = rowsToSnapshot([...rows.values()], report.version, report.source);
    return cachedSnap;
  }

  const { EMBEDDED_FIXTURE_NDJSON } = await import("./fixture-data");
  if (EMBEDDED_FIXTURE_NDJSON) {
    const { rows, report } = await ingestFromNdjsonText(EMBEDDED_FIXTURE_NDJSON, {
      allowSynthetic: false,
      verifyEvents: true,
      sourceLabel: "embedded-legacy",
    });
    cachedSnap = rowsToSnapshot([...rows.values()], report.version, report.source);
    return cachedSnap;
  }

  cachedSnap = { version: "empty", source: "none", rows: [], meta: { version: "empty", source: "none", count: 0, ts_min: 0, ts_max: 0 } };
  return cachedSnap;
}

export function resetSnapshotCache(): void {
  cachedSnap = null;
  embeddedSnap = null;
  metaCheckedAt = 0;
  cachedMetaVersion = "";
  resetCatalogAssetsCache();
}

const HOME_LINK = `</llms.txt>; rel="describedby", </.well-known/mcp/server-card.json>; rel="service-desc", </openapi.json>; rel="alternate"; type="application/openapi+json"`;

/** Compact machine card for Accept: application/json on GET /. Counts come from the snapshot only. */
export function homeDiscoveryCard(snap: Snapshot, origin: string): Record<string, unknown> {
  let crawled = 0;
  let checkout_mapped = 0;
  let btc_private = 0;
  for (const row of snap.rows) {
    if (row.status === "crawled") crawled++;
    const raw = parseRaw(row.raw_json);
    if (checkoutKnown(row, raw)) checkout_mapped++;
    if (row.btc !== null && row.btc >= 3) btc_private++;
  }
  const ep = (p: string) => `${origin}${p}`;
  return {
    name: "KlickyMart",
    description: "Public, signed map of which online stores software agents can reach, how far guest checkout gets, payment methods, and Bitcoin privacy. No key. POST /mcp is a public Streamable HTTP MCP server: read queries plus rate-limited Nostr and store submissions.",
    llms_txt: ep("/llms.txt"),
    llms_full_txt: ep("/llms-full.txt"),
    mcp: ep("/mcp"),
    mcp_server_card: ep("/.well-known/mcp/server-card.json"),
    openapi: ep("/openapi.json"),
    agent_card: ep("/.well-known/agent-card.json"),
    endpoints: {
      "/q": ep("/q"),
      "/check": ep("/check"),
      "/offers": ep("/offers"),
      "/landed": ep("/landed"),
      "/alternatives": ep("/alternatives"),
      "/submit": ep("/submit"),
      "/reviews": ep("/reviews"),
      "/local.json": ep("/local.json"),
      "/export.ndjson": ep("/export.ndjson"),
    },
    summary: { records: snap.rows.length, crawled, checkout_mapped, btc_private },
  };
}

function apiHeaders(version: string, filterMs: number): Record<string, string> {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "X-KM-Snapshot": version,
    "X-KM-Filter-Ms": filterMs.toFixed(3),
    "Cache-Control": "public, max-age=60, stale-while-revalidate=600",
    ...licenseResponseHeaders(),
  };
}

function err400(param: string, message: string): Response {
  return Response.json({ error: { code: "bad_param", message, param } }, { status: 400 });
}

/** Public hostname with a real TLD; no IPs, localhost or internal names. */
const UNINDEXED_OK = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
/** PQ-2: only public multi-label DNS names may be noted as unindexed stores or queued for a crawl. */
export function isQueueableHost(d: string): boolean {
  if (typeof d !== "string" || !UNINDEXED_OK.test(d)) return false;
  const labels = d.split(".");
  if (labels.length < 2) return false;
  if (isSpecialUseHost(d)) return false; // GP-5/PQ-2: shared special-use-name helper
  return true;
}
const UNINDEXED_NOTE = "This store is not in KlickyMart's index yet. Your note is kept and shown on its pending page, but it does not count toward the chart until KlickyBot has checked the store (robots.txt first, then terms, then public pages only).";
/** PQ-1 caps on new pending-crawl entries (counted per UTC day, only for accepted notes naming a new domain). */
export const PENDING_LIMITS = { perKeyPerDay: 5 /* PQ-4: base only; see pending-allowance.ts */, perIpPerDay: 10, globalPerDay: 200 } as const;
type PendingInfo = { queued_at: string | null; status: "pending check" | "not queued"; reason?: string };
async function pendingLookup(env: Env, d: string): Promise<PendingInfo> {
  let v: { queued_at: string } | null = null;
  try { v = env.KV ? await env.KV.get<{ queued_at: string }>(`pending:${d}`, "json") : null; } catch { /* KV optional */ }
  return { queued_at: v?.queued_at ?? null, status: "pending check" };
}
async function sha(s: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** Called only after a note is accepted (201). Dedupes by domain; enforces PENDING_LIMITS; one KV write per new domain plus counters (TTL 2 days). */
export async function enqueuePending(env: Env, d: string, pubkey: string | null, ip: string | null): Promise<PendingInfo> {
  if (env.PENDING_QUEUE_ENABLED !== "true") return { queued_at: null, status: "not queued", reason: "queue disabled" };
  if (!env.KV || !isQueueableHost(d)) return { queued_at: null, status: "not queued", reason: "not queueable" };
  const existing = await pendingLookup(env, d);
  if (existing.queued_at) return existing;
  const day = new Date().toISOString().slice(0, 10);
  const keys = [`pq:g:${day}`, `pq:i:${day}:${await sha(`${env.SUBMIT_SALT ?? ""}|${ip ?? "unknown"}`)}`];
  const caps: number[] = [PENDING_LIMITS.globalPerDay, PENDING_LIMITS.perIpPerDay];
  if (pubkey) { keys.push(`pq:k:${day}:${pubkey}`); caps.push(pendingKeyAllowance(await loadKeyRecord(env.DB, pubkey), Math.floor(Date.now() / 1000))); } // PQ-4
  const counts = await Promise.all(keys.map(async (k) => { try { return Number((await env.KV!.get(k)) ?? 0) || 0; } catch { return 0; } }));
  if (counts.some((n, i) => n >= caps[i])) return { queued_at: null, status: "not queued", reason: "pending-crawl queue daily cap reached" };
  const v = { queued_at: new Date().toISOString() };
  try {
    await env.KV.put(`pending:${d}`, JSON.stringify(v));
    await Promise.all(keys.map((k, i) => env.KV!.put(k, String(counts[i] + 1), { expirationTtl: 172800 })));
  } catch { return { queued_at: null, status: "not queued", reason: "kv error" }; }
  return { queued_at: v.queued_at, status: "pending check" };
}

/** GO-KM-TIPS-ZERO-R6 B7: a dry run must not use up the real limits (1 per key per merchant per day, 5 per key per day,
 * global intake). Dry runs get their own small budget: DRY_RUN_LIMITS.perHour per key and per salted IP hash (IPs are
 * kept only as a salted hash, like every other counter). The same validation path runs either way. */
export const DRY_RUN_LIMITS = { perHour: 20 };
async function dryRunOverBudget(env: Env, pubkey: string | null, ip: string | null, now = Date.now()): Promise<boolean> {
  if (!env.DB || !pubkey) return false;
  const hour = Math.floor(now / 3_600_000);
  const items = [{ k: `rd:pk:${pubkey}:${hour}`, limit: DRY_RUN_LIMITS.perHour, ttlS: 7200 }];
  if (ip) items.push({ k: `rd:ip:${await sha(`${env.SUBMIT_SALT ?? ""}|${ip}`)}:${hour}`, limit: DRY_RUN_LIMITS.perHour, ttlS: 7200 });
  try { return !!(await takeAll(env.DB, items)); } catch { return false; }
}
/** B7: read-only. Which limits a REAL submit would hit right now (used / limit and would_hit); nothing is taken. */
async function limitsPreview(env: Env, pubkey: string, d: string, now = Date.now()) {
  const day = utcDay(now);
  const out = { per_key_per_day: { limit: REVIEW_LIMITS.perPubkeyPerDay, used: 0, would_hit: false },
    per_key_per_merchant_per_day: { limit: REVIEW_LIMITS.perPubkeyPerDomainPerDay, used: 0, would_hit: false },
    global_per_day: { limit: REVIEW_LIMITS.globalPerDay, used: 0, would_hit: false },
    per_key_notes_per_day: { limit: REVIEW_LIMITS.perPubkeyPerDay, used: 0, would_hit: false },
    any_limit_would_hit: [] as string[],
    note: `these are read-only: the dry run took nothing. A real submit would use one slot of each ${REVIEW_LIMITS.perPubkeyPerDay}-per-key-per-day and ${REVIEW_LIMITS.perPubkeyPerDomainPerDay}-per-key-per-merchant-per-day limit.` };
  if (!env.DB) return out;
  try {
    const r = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(d = ?) AS nd FROM reviews WHERE pubkey = ? AND received_day = ?").bind(d, pubkey, day).first<{ n: number; nd: number | null }>();
    out.per_key_per_day.used = r?.n ?? 0; out.per_key_per_merchant_per_day.used = r?.nd ?? 0;
  } catch { /* migration pending */ }
  try { out.global_per_day.used = (await env.DB.prepare("SELECT COUNT(*) AS n FROM reviews WHERE received_day = ?").bind(day).first<{ n: number }>())?.n ?? 0; } catch { /* migration pending */ }
  try { out.per_key_notes_per_day.used = (await env.DB.prepare("SELECT COUNT(*) AS n FROM experiences WHERE pubkey = ? AND received_day = ?").bind(pubkey, day).first<{ n: number }>())?.n ?? 0; } catch { /* migration pending */ }
  for (const [k, v] of Object.entries(out)) if (k !== "any_limit_would_hit" && k !== "note" && (v as { limit: number; used: number }).used >= (v as { limit: number }).limit) {
    (v as { would_hit: boolean }).would_hit = true; out.any_limit_would_hit.push(k);
  }
  return out;
}
/** Truthful chart status (KM-007 / K10-001): a basis=visit note about an indexed store still counts only once its key
 * clears the key-age gate that loadAggregates() applies. counts_after says when. */
async function keyAgeBody(db: D1Database | undefined, pubkey: string, eligible: boolean): Promise<{ counts_toward_chart: boolean; counts_after?: string; key_age_note?: string }> {
  if (!eligible) return { counts_toward_chart: false };
  const k = await keyRankStatus(db, pubkey.toLowerCase(), Math.floor(Date.now() / 1000));
  if (k.key_counts_now) return { counts_toward_chart: true };
  return { counts_toward_chart: false, counts_after: k.counts_after, key_age_note: `notes from keys KlickyMart first saw less than ${MIN_RANK_KEY_AGE_S / 86400} days ago are kept and shown but do not count toward the chart until counts_after` };
}

async function submitReview(env: Env, snap: Snapshot, body: unknown, dryRun: boolean, ip: string | null = null): Promise<{ status: number; body: Record<string, unknown> }> {
  const limitCtx: SaltLimitCtx = { salt: env.SUBMIT_SALT ?? "", ip, productionSaltMissing: saltRequiredButMissing(env) };
  const known = new Set([...snap.rows.map((r) => r.d), SELFTEST_DOMAIN]);
  const p = parseReviewEvent(body, (d) => known.has(d));
  // #4/#28: experience notes may name a store we have not indexed yet (e.g. one a live search surfaced). They are kept,
  // marked store_indexed:false, and the domain joins the pending-crawl queue (robots.txt first when KlickyBot gets to it).
  // B6: the documented created_at window (7 days back, 600 s of skew forward) applies to every POST /reviews body, including
  // the shopping-experience path (it used to accept up to 30 days here). Relay ingest keeps its own 60-day window.
  const x = parseExperience(body, (d) => known.has(d) || isQueueableHost(d), Date.now(), { maxAgeS: REVIEW_LIMITS.maxAgeS });
  const unindexed = x.ok && !known.has(x.value.d);
  const queueOn = unindexed && x.ok && env.PENDING_QUEUE_ENABLED === "true";
  // PQ-1: read-only here; the queue entry is written only on the accepted (201) path below.
  const pendingInfo: PendingInfo | null = queueOn && x.ok ? await pendingLookup(env, x.value.d) : null;
  const ux: Record<string, unknown> = unindexed ? { store_indexed: false, pending_crawl: pendingInfo, store_note: UNINDEXED_NOTE } : {};
  if (env.DB && (p.ok || x.ok)) {
    const ev0 = body as Ev;
    try {
      const tb = await env.DB.prepare("SELECT pubkey FROM tombstones WHERE id = ? AND pubkey = ?").bind(ev0.id, ev0.pubkey).first<{ pubkey: string }>(); // KM-010
      if (tb) return { status: 410, body: { ok: false, error: { code: "deleted", message: "this event was deleted by its author (NIP-09) and cannot be resubmitted" } } };
    } catch { /* migration pending */ }
  }
  if (!p.ok && !x.ok) return { status: 400, body: { ok: false, error: { code: x.code === "not_an_experience" || x.code === "bad_kind" ? p.code : x.code, message: x.code === "not_an_experience" || x.code === "bad_kind" ? p.message : x.message } } };
  // B7: one dry-run path for both shapes: same validation, no real limit used, own 20/hour key+IP budget, and a read-only
  // report of the limits a real submit would hit. Nothing below (counts, takes, storage) runs for a dry run.
  if (dryRun) {
    const pk0 = p.ok ? p.value.pubkey : x.ok ? x.value.pubkey : null;
    const d0 = p.ok ? p.value.d : x.ok ? x.value.d : null;
    if (!env.DB) return { status: 503, body: { ok: false, dry_run: true, error: { code: "no_db", message: "storage unavailable" } } };
    if (await dryRunOverBudget(env, pk0, ip)) return { status: 429, body: { ok: false, dry_run: true, stored: false, error: { code: "rate_limited", message: `dry runs are limited to ${DRY_RUN_LIMITS.perHour} per hour per key and per IP; nothing was stored and no review limit was used. A real submit has its own limits (${REVIEW_LIMITS.perPubkeyPerDay} per key per day, ${REVIEW_LIMITS.perPubkeyPerDomainPerDay} per key per merchant per day) and is not affected by this one` } } };
    const lim = pk0 && d0 ? await limitsPreview(env, pk0, d0) : null;
    const extra: Record<string, unknown> = { dry_run: true, stored: false, ...(lim ? { limits_would_apply: lim } : {}) };
    if (!p.ok && x.ok) {
      const ka = await keyAgeBody(env.DB, x.value.pubkey, x.value.basis === "visit" && !unindexed);
      return { status: 200, body: { ok: true, ...extra, id: x.value.id, d: x.value.d, structured: x.value.structured, basis: x.value.basis, ...ka, ...DRY_RUN_NOTE(ka.counts_toward_chart), ...(x.value.basis === "visit" ? {} : { chart_note: `basis "${x.value.basis}": kept and shown with the store, but only basis=visit notes count toward the chart` }), ...ux, warnings: x.value.warnings } };
    }
    if (p.ok) {
      const xb = x.ok ? { structured: x.value.structured, basis: x.value.basis, ...(await keyAgeBody(env.DB, x.value.pubkey, x.value.basis === "visit")), ...(x.value.basis === "visit" ? {} : { chart_note: `basis "${x.value.basis}": kept and shown with the store, but only basis=visit notes count toward the chart` }), warnings: x.value.warnings } : {};
      return { status: 200, body: { ok: true, ...extra, id: p.value.id, d: p.value.d, ...xb, ...(x.ok ? DRY_RUN_NOTE(Boolean((xb as { counts_toward_chart?: boolean }).counts_toward_chart)) : {}) } };
    }
    return { status: 400, body: { ok: false, dry_run: true, error: { code: "bad_event", message: "body must be a signed kind 422 event" } } }; // unreachable: both shapes failed above
  }
  if (!p.ok && x.ok) {
    // Structured shopping-experience 422 (or #klickymart kind 1) without the legacy review tags.
    // GO-KM-BEACON-4A: fail closed before any experience write when the production salt is missing.
    if (limitCtx.productionSaltMissing) return { status: 503, body: { ok: false, error: { code: "not_configured", message: "rate-limit salt (SUBMIT_SALT) not configured" } } };
    if (!env.DB) return { status: 503, body: { ok: false, error: { code: "no_db", message: "storage unavailable" } } };
    const ka = await keyAgeBody(env.DB, x.value.pubkey, x.value.basis === "visit" && !unindexed);
    try {
      const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM experiences WHERE pubkey = ? AND received_day = ?").bind(x.value.pubkey, new Date().toISOString().slice(0, 10)).first<{ n: number }>();
      if ((n?.n ?? 0) >= REVIEW_LIMITS.perPubkeyPerDay) return { status: 429, body: { ok: false, error: { code: "rate_limited", message: `max ${REVIEW_LIMITS.perPubkeyPerDay} notes per key per day` } } };
      if (!(await env.DB.prepare("SELECT 1 FROM experiences WHERE id = ?").bind(x.value.id).first())) {
        const hit = await exTake(env.DB, x.value.id, x.value.pubkey, limitCtx); // KM-008, R5-003 + salted-IP + global
        if (hit === "salt") return { status: 503, body: { ok: false, error: { code: "not_configured", message: "rate-limit salt (SUBMIT_SALT) not configured" } } };
        if (hit) return { status: 429, body: { ok: false, error: { code: "rate_limited", message: hit.k.startsWith("rv:ip:") ? `max ${REVIEW_IP_PER_DAY} notes per network per day` : hit.k.startsWith("rv:g:") ? "daily review intake is full; publish to relays and try tomorrow" : `max ${REVIEW_LIMITS.perPubkeyPerDay} notes per key per day` } } };
      }
      const st = await storeExperience(env.DB, x.value, body, { source: "post" });
      if (st === "stored") await refreshFlagCache(env.DB, await buildFlagStatic(snap, env));
      if (st === "stored" && queueOn) ux.pending_crawl = await enqueuePending(env, x.value.d, x.value.pubkey, ip);
      return { status: st === "stored" ? 201 : 200, body: { ok: true, id: x.value.id, d: x.value.d, structured: x.value.structured, basis: x.value.basis, ...ka, ...ux, stored: st === "stored", duplicate: st === "duplicate", chart_url: "/chart", warnings: x.value.warnings } };
    } catch { return { status: 503, body: { ok: false, error: { code: "storage_error", message: "experience storage not ready" } } }; }
  }
  if (!p.ok) return { status: 400, body: { ok: false, error: { code: p.code, message: p.message } } };
  if (limitCtx.productionSaltMissing) return { status: 503, body: { ok: false, error: { code: "not_configured", message: "rate-limit salt (SUBMIT_SALT) not configured" } } };
  if (!env.DB) return { status: 503, body: { ok: false, error: { code: "no_db", message: "storage unavailable" } } };
  try {
    const rl = await rateLimitCheck(env.DB, p.value, Date.now(), limitCtx);
    if (rl) return { status: rl.code === "not_configured" ? 503 : 429, body: { ok: false, error: rl } };
    const xb = x.ok ? { structured: x.value.structured, basis: x.value.basis, ...(await keyAgeBody(env.DB, x.value.pubkey, x.value.basis === "visit")), ...(x.value.basis === "visit" ? {} : { chart_note: `basis "${x.value.basis}": kept and shown with the store, but only basis=visit notes count toward the chart` }), warnings: x.value.warnings } : {};
    let proof_status: string | null = null;
    if (p.value.fulfillment || p.value.proof) {
      const get = async (id?: string | null) => { if (!id) return null; const r = await env.DB.prepare("SELECT raw_json FROM nostr_events WHERE id = ?").bind(id).first<{ raw_json: string }>(); return r ? (JSON.parse(r.raw_json) as Ev) : null; };
      const ev = body as Ev;
      try { proof_status = checkProof(ev, await get(p.value.fulfillment), await get(ev.tags.find((t) => t[0] === "zap")?.[1]), await storeBindings(env.DB, p.value.d), p.value.d); proof_status = await bindProof(env.DB, proof_status, ev, Math.floor(Date.now() / 1000)); } catch { proof_status = "unverified-claim"; }
    }
    const st = await storeReview(env.DB, p.value, body, Date.now(), { source: "post", proof_status });
    if (x.ok) { try { await storeExperience(env.DB, x.value, body, { source: "post", proof_status }); } catch { /* migration pending */ } }
    await markFacilitatedHistory(env.DB, p.value.d);
    await refreshFlagCache(env.DB, await buildFlagStatic(snap, env));
    return { status: st === "stored" ? 201 : 200, body: { ok: true, id: p.value.id, d: p.value.d, stored: st === "stored", duplicate: st === "duplicate", review_url: `/merchant/${p.value.d}#reviews`, ...xb } };
  } catch {
    return { status: 503, body: { ok: false, error: { code: "storage_error", message: "reviews storage not ready" } } };
  }
}

/** GO-KM-D1-SCANS: the heavy public GETs (and the three read-only MCP tools) answer from a short-TTL edge cache, so a
 * repeated request costs 0 D1 rows. The key is built from the route plus only its documented, normalized params, so junk
 * params cannot mint entries; bodies are exactly what the handler produced. Everything not in edge-cache.ts is untouched. */
/** Strict page CSP for /local and /local/offer. connect-src is exactly LOCAL_RELAYS (plus self). */
export function localPageHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; script-src 'self'; connect-src 'self' ${LOCAL_RELAYS.join(" ")}; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
    "Referrer-Policy": "no-referrer",
  };
}

let knownMcpToolNames: ReadonlySet<string> | undefined;
function knownMcpToolNamesSet(): ReadonlySet<string> {
  if (!knownMcpToolNames) {
    const list = mcpToolsList({ facilitate: true, watchEnabled: true, arbitrationEnabled: true }) as { tools: { name: string }[] };
    knownMcpToolNames = new Set(list.tools.map((t) => t.name));
  }
  return knownMcpToolNames;
}

/** One agent_visits upsert. `/mcp` is stored as a method/tool sub-path, never the bare path, and never twice. */
async function countVisit(db: D1Database | undefined, request: Request, path: string, parsedMcp: { method: string; params: unknown } | null): Promise<void> {
  const visitPath = path === "/mcp" ? mcpVisitPath(request.method, parsedMcp, knownMcpToolNamesSet()) : path;
  const info = path === "/mcp" && parsedMcp?.method === "initialize" ? clientInfoName(parsedMcp.params) : null;
  await recordAgentVisit(db, visitPath, request.headers.get("User-Agent"), Date.now(), { source: request.headers.get("X-KM-Source"), clientInfoName: info });
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const earlyPath = new URL(request.url).pathname.replace(/\/$/, "") || "/";
  if (earlyPath === "/arbitration/verify" && !arbitrationEnabled(env)) {
    return Response.json({ error: "arbitration_disabled" }, { status: 404, headers: arbitrationHeaders() });
  }
  let bodyText: string | undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (request.method === "POST" && earlyPath === "/arbitration/verify") {
      const capped = await readCapped(request.clone(), ARBITRATION_BODY_MAX);
      if (capped === null) {
        return Response.json({ ok: false, error: "too_large", disclaimer: ARBITRATION_DISCLAIMER }, { status: 413, headers: arbitrationHeaders() });
      }
      bodyText = capped;
    } else if (request.method === "POST" && earlyPath === "/mcp") {
      const capped = await readCapped(request.clone(), MCP_BODY_MAX);
      if (capped === null) {
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "body too large" } }, { status: 413, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
      }
      bodyText = capped;
    } else {
      bodyText = await request.clone().text().catch(() => "");
    }
  }
  const plan = planEdgeCache(request, env, bodyText);
  if (!plan) return withRequestMemo(request, env);
  const hit = await readEdgeCache(plan);
  if (hit) {
    // F1 B8: a cache hit still counts the visit. recordAgentVisit is ONE upsert (single statement) and only for the paths
    // it counts (/mcp sub-paths, /q, /check, /llms.txt, /export.ndjson); every other route writes nothing. The served body
    // may show a visit count up to one TTL old, which is the staleness the cache already allows.
    const path = new URL(request.url).pathname.replace(/\/$/, "") || "/";
    await countVisit(env.DB, request, path, path === "/mcp" && request.method === "POST" ? parseMcpRequest(bodyText ?? "") : null);
    return hit;
  }
  const res = await withRequestMemo(request, env);
  if (res.status === 200 && !res.headers.has("Set-Cookie") && !/no-store/i.test(res.headers.get("Cache-Control") ?? "")) {
    await writeEdgeCache(plan, res.clone());
  }
  return res;
}

/** Every request gets its own memo scope, so helpers that need the same aggregates/flags/tips/tiers load them once.
 * F1 B5: the scope is per-request async context (AsyncLocalStorage), not a module-level stack, so two requests interleaved
 * in one isolate cannot read or pop each other's memo. */
async function withRequestMemo(request: Request, env: Env): Promise<Response> {
  return withRequestMemoScope(() => routeRequest(request, env));
}

const CLIENT_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; object-src 'none'; connect-src wss: ws:";

function clientSecurityHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers(extra);
  headers.set("Content-Security-Policy", CLIENT_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  return headers;
}

/** Static zero-server client. No Worker API, no inline script, relays only. */
async function maybeServeStaticClient(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const clientRoot = "/client";
  if (path !== clientRoot && !path.startsWith(`${clientRoot}/`)) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("method not allowed", { status: 405, headers: clientSecurityHeaders({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }) });
  }
  if (path.length === clientRoot.length) {
    return new Response(null, { status: 308, headers: clientSecurityHeaders({ Location: "/client/", "Cache-Control": "no-store" }) });
  }
  if (path.includes("..")) {
    return new Response("not found", { status: 404, headers: clientSecurityHeaders({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }) });
  }
  const assetPath = path === `${clientRoot}/` ? "/client/index.html" : path;
  const asset = await env.ASSETS.fetch(new Request(new URL(assetPath, url.origin), { method: "GET" }));
  if (!asset.ok) {
    return new Response("not found", { status: 404, headers: clientSecurityHeaders({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }) });
  }
  const headers = clientSecurityHeaders();
  const type = asset.headers.get("Content-Type");
  if (type) headers.set("Content-Type", type);
  headers.set("Cache-Control", "public, max-age=60");
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(asset.body, { status: 200, headers });
}

async function routeRequest(request: Request, env: Env): Promise<Response> {
  const earlyUrl = new URL(request.url);
  const clientRes = await maybeServeStaticClient(request, env, earlyUrl);
  if (clientRes) return clientRes;
  setCustodialZapperKeys(env.CUSTODIAL_ZAPPER_KEYS);
  const url = earlyUrl;
  const origin = env.SITE_ORIGIN || `${url.protocol}//${url.host}`;
  const path = url.pathname.replace(/\/$/, "") || "/";

  // Before countVisit and loadSnapshot: zero catalog/D1 reads. Rate-limit D1 happens only inside the verify handler.
  if (path === "/arbitration/verify") {
    if (!arbitrationEnabled(env)) {
      return Response.json({ error: "arbitration_disabled" }, { status: 404, headers: arbitrationHeaders() });
    }
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          ...arbitrationHeaders(),
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          Allow: "POST, OPTIONS",
        },
      });
    }
    if (request.method !== "POST") {
      return Response.json({ ok: false, error: "method_not_allowed", disclaimer: ARBITRATION_DISCLAIMER }, { status: 405, headers: { ...arbitrationHeaders(), Allow: "POST, OPTIONS" } });
    }
    const raw = await request.text();
    const r = await verifyArbitrationHttp(raw, {
      db: env.DB,
      salt: env.SUBMIT_SALT ?? "",
      ip: request.headers.get("cf-connecting-ip"),
      productionSaltMissing: saltRequiredButMissing(env),
      excludedOperatorPubkeys: excludedOperatorPubkeys(env),
    });
    return Response.json(r.body, { status: r.status, headers: arbitrationHeaders() });
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" } });
  }

  // /mcp is counted once, after the JSON-RPC body is parsed (POST) or inside the GET 405 handler.
  if (path === "/mcp") {
    if (request.method !== "GET" && request.method !== "POST") await countVisit(env.DB, request, path, null);
  } else {
    await countVisit(env.DB, request, path, null);
  }

  const snap = await loadSnapshot(env);
  const shell = buildPageShell(snap, env, url);
  const accept0 = request.headers.get("Accept") ?? "";
  const mcpListOpts: McpListOpts = { facilitate: facilitationEnabled(env), watchEnabled: env.WATCH_TOOL_ENABLED === "1", arbitrationEnabled: arbitrationEnabled(env) };
  // Negotiate before the HTML visit read. A JSON home must not pay visitsToday, and must not re-enter handleRequest.
  if (request.method === "GET" && path === "/" && negotiateHome(accept0) === "json") {
    return Response.json(homeDiscoveryCard(snap, origin), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Vary": "Accept",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=60",
      },
    });
  }
  if (request.method === "GET" && (accept0.includes("text/html") || !accept0) && !path.includes(".")) {
    shell.agentVisitsToday = await visitsToday(env.DB);
  }

  const crawlerHex = crawlerPubkeyHexFromSnapshot(snap, env.CRAWLER_PUBKEY_HEX);
  const aTagFor = (d: string) => (crawlerHex ? `${K31420}:${crawlerHex}:${d}` : null);
  const arbitrationExcluded = () => excludedOperatorPubkeys(env, [crawlerHex]);

  const tiersFor = async (ds: string[]): Promise<Map<string, TrustInfo>> => {
    const rawBy = new Map(snap.rows.map((r) => [r.d, r]));
    return computeTrustTiers(env.DB, ds, (d) => { const r = rawBy.get(d); return r ? parseRaw(r.raw_json) : null; });
  };
  const allTiers = () => tiersFor(snap.rows.map((r) => r.d));
  /** min_trust filters the snapshot BEFORE paging, so total/next stay correct. */
  const trustSnap = async (minTrust: string | null): Promise<Snapshot> => {
    if (!minTrust) return snap;
    const t = await allTiers();
    return { ...snap, rows: snap.rows.filter((r) => meetsMinTrust(t.get(r.d)?.trust_tier, minTrust)) };
  };
  const submitCtx = (via: "post" | "mcp" | "nostr", dryRun: boolean) => ({ db: env.DB, indexed: new Set(snap.rows.map((r) => r.d)), salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip"), via, dryRun, origin });
  // Misses and shallow stores only. Self header skips telemetry, never rate limits. Deep-store hits never reach this (edge cache returns first).
  const queueCheckDemand = (bodies: Record<string, unknown>[]) => {
    if (isSelfDemandSource(request.headers.get("X-KM-Source"))) return Promise.resolve();
    const items = demandItemsFromChecks(bodies);
    if (!items.length) return Promise.resolve();
    return recordDemand(env.DB, items);
  };
  const flagCtx = () => ({ salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip"), inIndex: (host: string) => findRow(snap, host)?.d ?? null, productionSaltMissing: saltRequiredButMissing(env) });
  const saltCtx = (): SaltLimitCtx => ({ salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip"), productionSaltMissing: saltRequiredButMissing(env) });
  const handleSubmit = async (body: Record<string, unknown>, via: "post" | "mcp", dryRun: boolean) => {
    const evIn = body.event ?? (typeof body.kind === "number" ? body : null);
    if (evIn) {
      if (Array.isArray((evIn as { tags?: unknown }).tags) && ((evIn as { tags: unknown[][] }).tags).some((t) => Array.isArray(t) && t[0] === "claim")) return { status: 400, body: { ok: false, status: "rejected", reason: "claim events go to POST /claim/dns or /claim/page", error: { code: "use_claim_endpoint", message: "claim events go to POST /claim/dns or /claim/page" } } }; // GO-KM-CLAIM-EASY: page claims have their own route
      const p = parseSuggestionEvent(evIn);
      if (!p.ok) return { status: 400, body: { ok: false, status: "rejected", reason: p.message, error: { code: p.code, message: p.message } } };
      return submitStore(body as SubmitInput, { ...submitCtx(via, dryRun), via: "nostr", signed: p.value });
    }
    return submitStore(body as SubmitInput, submitCtx(via, dryRun));
  };

  if (path === "/submit" && request.method === "POST") {
    const text = await request.text();
    if (text.length > 16384) return Response.json({ ok: false, error: { code: "too_large", message: "body too large" } }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: "body must be JSON: {domain, category?, note?, evidence_url?, submitter?: {agent_name?}} or a signed kind 1420 event" } }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ ok: false, error: { code: "bad_json", message: "body must be a JSON object" } }, { status: 400 });
    const r = await handleSubmit(body as Record<string, unknown>, "post", url.searchParams.get("dry_run") === "1" || (body as { dry_run?: unknown }).dry_run === true);
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
  }
  if (path === "/submit/follow-set" && request.method === "POST") {
    const text = await readCapped(request, FOLLOW_SET_MAX_BYTES);
    if (text === null) return Response.json({ ok: false, error: { code: "too_large", message: "body too large" } }, { status: 413, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
    const r = await submitFollowSet(env.DB, text, { salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip"), productionSaltMissing: saltRequiredButMissing(env) });
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
  }
  const qs = path.match(/^\/submit\/queue\/([^/]+)\/status$/);
  if (qs && request.method === "POST") {
    if (!env.INGEST_TOKEN) return Response.json({ ok: false, error: { code: "disabled", message: "queue status updates are not enabled" } }, { status: 404 });
    if (request.headers.get("Authorization") !== `Bearer ${env.INGEST_TOKEN}`) return Response.json({ ok: false, error: { code: "unauthorized", message: "Bearer token required" } }, { status: 401 });
    let b: { status?: unknown; reason?: unknown };
    try { b = await request.json(); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: "body must be JSON {status, reason?}" } }, { status: 400 }); }
    const r = await setQueueStatus(env.DB, decodeURIComponent(qs[1]!), b.status, b.reason, url.searchParams.get("dry_run") === "1");
    return Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
  }
  if (path === "/claim/dns" && request.method === "POST") {
    let b: unknown;
    const raw = await request.text();
    if (raw.length > 8192) return Response.json({ ok: false, error: { code: "too_large", message: "body too large" } }, { status: 413 });
    try { b = JSON.parse(raw); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: "body must be JSON: {event} (signed kind 1423 with [\"claim\",\"dns\"|\"revoke\"]) or {domain} to re-check" } }, { status: 400 }); }
    if (!b || typeof b !== "object") return Response.json({ ok: false, error: { code: "bad_json", message: "body must be a JSON object" } }, { status: 400 });
    const r = await handleDnsClaim(env.DB, b as Record<string, unknown>, { dryRun: url.searchParams.get("dry_run") === "1" });
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if (path === "/claim/dns" && request.method === "GET") {
    const d = (url.searchParams.get("domain") ?? "").toLowerCase().replace(/^www\./, "");
    if (!d) return Response.json({ how: `1) Add a TXT record at _klickymart.<domain> with one proof line: ${claimLine("<npub>")} (the bare npub or the 64-hex key also counts, but the ${CLAIM_FLOAT_TOKEN} token must be on the same line; a key alone, a float alone or a wrong hash is no proof). 2) POST /claim/dns {event} with a kind 1423 you signed: tags [["r", <domain>], ["claim", "dns"]]. Revoke with ["claim", "revoke"] signed by the same key. POST {domain} re-checks the TXT; if the line is gone the claim becomes dns-removed. ?dry_run=1 validates without storing.` }, { headers: { "Access-Control-Allow-Origin": "*" } });
    return Response.json({ domain: d, claims: await claimStatus(env.DB, d) }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if (path === "/claim/page" && request.method === "POST") {
    let b: unknown;
    const raw = await request.text();
    if (raw.length > 8192) return Response.json({ ok: false, error: { code: "too_large", message: "body too large" } }, { status: 413 });
    try { b = JSON.parse(raw); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: "body must be JSON: {event} (signed kind 1423 with [\"claim\",\"page\"|\"revoke\"]) or {domain} to re-check" } }, { status: 400 }); }
    if (!b || typeof b !== "object") return Response.json({ ok: false, error: { code: "bad_json", message: "body must be a JSON object" } }, { status: 400 });
    const r = await handlePageClaim(env.DB, b as Record<string, unknown>, { dryRun: url.searchParams.get("dry_run") === "1" });
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if (path === "/claim/page" && request.method === "GET") {
    const d = (url.searchParams.get("domain") ?? "").toLowerCase().replace(/^www\./, "");
    if (!d) return Response.json({ how: `1) Publish one proof line: ${claimLine("<npub>")} in https://<domain>/.well-known/klickymart.txt or as <meta name="klickymart-claim" content="${claimLine("<npub>")}"> on the homepage (the bare npub or the 64-hex key also counts, but the ${CLAIM_FLOAT_TOKEN} token must be on the same line; a key alone, a float alone or a wrong hash is no proof). 2) POST /claim/page {event} with a kind 1423 you signed: tags [["r", <domain>], ["claim", "page"]]. Revoke with ["claim", "revoke"] signed by the same key. POST {domain} re-checks the page; if the line is gone the claim becomes page-removed. ?dry_run=1 validates without storing. robots.txt is read first and a disallow means no proof.` }, { headers: { "Access-Control-Allow-Origin": "*" } });
    return Response.json({ domain: d, claims: await claimStatus(env.DB, d) }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if (path === "/submit/demand.ndjson" && request.method === "GET") {
    const noStore = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };
    if (!env.INGEST_TOKEN) return Response.json({ ok: false, error: { code: "disabled", message: "demand pull is not enabled" } }, { status: 404, headers: noStore });
    // Header only. A token in the query string is ignored (it would land in logs and cache keys).
    if (!bearerOk(request.headers.get("Authorization"), env.INGEST_TOKEN)) return Response.json({ ok: false, error: { code: "unauthorized", message: "Bearer token required" } }, { status: 401, headers: noStore });
    const rows = await readDemandQueue(env.DB);
    const body = rows.map((x) => JSON.stringify(x)).join("\n") + (rows.length ? "\n" : "");
    return new Response(body, { headers: { "Content-Type": "application/x-ndjson", ...noStore, "X-Count": String(rows.length), ...(rows.length ? {} : { "X-KM-Empty-OK": "1" }) } });
  }
  // Before the /submit/<id> catch-all below. Bearer header only; never a query-string token; never edge-cached.
  if (path === "/submit/swarm-work.ndjson" && request.method === "GET") {
    const noStore = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };
    if (!env.INGEST_TOKEN) return Response.json({ ok: false, error: { code: "disabled", message: "swarm work pull is not enabled" } }, { status: 404, headers: noStore });
    if (!bearerOk(request.headers.get("Authorization"), env.INGEST_TOKEN)) return Response.json({ ok: false, error: { code: "unauthorized", message: "Bearer token required" } }, { status: 401, headers: noStore });
    const nowS = Math.floor(Date.now() / 1000);
    const parsed = parseSwarmWorkQuery(url.searchParams, nowS);
    if (!parsed.ok) return Response.json({ ok: false, error: { code: "bad_param", message: parsed.message } }, { status: 400, headers: noStore });
    const built = await buildSwarmWork(env, parsed.q, nowS);
    if (!built.ok) return Response.json({ ok: false, error: { code: "storage_unavailable", message: built.message } }, { status: built.status, headers: noStore });
    if (parsed.q.format === "json") return Response.json(swarmJsonBody(built.result), { headers: noStore });
    const nd = swarmNdjsonBody(built.result);
    return new Response(nd.body, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        ...noStore,
        "X-Count": String(nd.workLines),
        "X-KM-Skipped-Swarm": String(built.result.meta.skipped_covered_by_swarm),
        "X-KM-Truncated": built.result.meta.truncated ? "1" : "0",
        ...(nd.workLines ? {} : { "X-KM-Empty-OK": "1" }),
      },
    });
  }
  if ((path === "/submit/queue.ndjson" || path === "/submit/queue.json") && request.method === "GET") {
    const st = url.searchParams.get("state") ?? "pending";
    if (!["pending", "review", "crawled", "refused", "error"].includes(st)) return err400("state", "state is pending | review | crawled | refused | error");
    const items = await exportQueue(env.DB, { state: st, since: Number(url.searchParams.get("since") ?? 0) || 0, limit: Number(url.searchParams.get("limit") ?? 500) || 500 });
    if (path.endsWith(".ndjson")) return new Response(items.map((x) => JSON.stringify(x)).join("\n") + (items.length ? "\n" : ""), { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "X-Count": String(items.length), ...(items.length ? {} : { "X-KM-Empty-OK": "1" }) } });
    return Response.json({ ...licenseMetaBlock(), count: items.length, state: st, items, note: "Community-submitted domains waiting for the gated crawl (run on the KlickyMart box via crawler/gate.py, never from the Worker). Submitters only gave a domain, a category hint and a note." }, { headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
  }
  if (path === "/submit" && request.method === "GET") {
    return Response.json({ ...licenseMetaBlock(), how: "POST /submit {domain, category?, note?, evidence_url?, submitter?: {agent_name?}} (add ?dry_run=1 to validate without storing), MCP submit_store, or publish a signed kind 1420 note with [\"r\", domain], [\"t\", category] and optional [\"proof\", url] tags.", kind: NOSTR_KIND_STORE_SUGGESTION, statuses: ["queued", "duplicate", "rejected"], tiers: TIERS, trust_rules: TRUST_RULES, queue: `${origin}/submit/queue.json` }, { headers: { "Access-Control-Allow-Origin": "*" } });
  }
  if (path.startsWith("/submit/") && request.method === "GET") {
    const id = decodeURIComponent(path.slice("/submit/".length));
    const r = /^(sub_[0-9a-f]{20}|[0-9a-f]{64})$/.test(id) ? await getSubmission(env.DB, id, origin) : null;
    if (!r) return Response.json({ error: { code: "not_found", message: "no submission with that id" } }, { status: 404, headers: { "Access-Control-Allow-Origin": "*" } });
    return Response.json({ ...licenseMetaBlock(), ...r }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }

  if (path === "/reviews" && request.method === "POST") {
    const text = await request.text();
    if (text.length > REVIEW_LIMITS.maxBytes) return Response.json({ ok: false, error: { code: "too_large", message: "event too large" } }, { status: 413 });
    let ev: unknown;
    try { ev = JSON.parse(text); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: "body must be JSON" } }, { status: 400 }); }
    const dry = url.searchParams.get("dry_run") === "1";
    const r = await submitReview(env, snap, ev, dry, request.headers.get("cf-connecting-ip"));
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
  }

  // GO-KM-STALL: the in-person shelf takes signed events only. `{event: <signed kind 30420>}` for a card and
  // `{event: <signed kind 3>}` for a follow list. The six card fields are never accepted as an unsigned form post.
  if (path === "/local" && request.method === "POST") {
    const text = await request.text();
    if (text.length > STALL_LIMITS.maxBytes) return Response.json({ ok: false, error: { code: "too_large", message: "event too large" } }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: 'body must be JSON: {"event": <signed kind 30420>}' } }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body) || !("event" in body)) return Response.json({ ok: false, error: { code: "bad_json", message: 'body must be JSON: {"event": <signed kind 30420>}' } }, { status: 400 });
    const r = await submitStall(env.DB, (body as { event: unknown }).event, saltCtx());
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
  }
  // GO-KM-OFFER: one signed kind 30421 on the signer's own stored stall, nothing else. `{event: <signed 30421>}`, and the
  // four offer fields are never accepted as an unsigned form post.
  if (path === "/local/offer" && request.method === "POST") {
    const text = await request.text();
    if (text.length > OFFER_LIMITS.maxBytes) return Response.json({ ok: false, error: { code: "too_large", message: "event too large" } }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: 'body must be JSON: {"event": <signed kind 30421>}' } }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body) || !("event" in body)) return Response.json({ ok: false, error: { code: "bad_json", message: 'body must be JSON: {"event": <signed kind 30421>}' } }, { status: 400 });
    const r = await submitOffer(env.DB, (body as { event: unknown }).event, saltCtx());
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
  }
  if (path === "/local/follows" && request.method === "POST") {
    const text = await request.text();
    if (text.length > STALL_LIMITS.maxFollowsBytes) return Response.json({ ok: false, error: { code: "too_large", message: "event too large" } }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: 'body must be JSON: {"event": <signed kind 3>}' } }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body) || !("event" in body)) return Response.json({ ok: false, error: { code: "bad_json", message: 'body must be JSON: {"event": <signed kind 3>}' } }, { status: 400 });
    const r = await submitStallFollows(env.DB, (body as { event: unknown }).event, saltCtx());
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
  }

  if (path === "/facilitate" && request.method === "POST" && !facilitationEnabled(env)) {
    return Response.json(FACILITATION_PAUSED_BODY, { status: 503, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if (path === "/facilitate" && request.method === "GET" && !facilitationEnabled(env)) {
    return Response.json({ ...FACILITATION_PAUSED_BODY, facilitator_npub: FACILITATOR_NPUB }, { status: 503, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if (path === "/facilitate" && request.method === "POST") {
    const text = await request.text();
    if (text.length > REVIEW_LIMITS.maxBytes) return Response.json({ ok: false, error: { code: "too_large", message: "body too large" } }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: "body must be JSON" } }, { status: 400 }); }
    const known = new Set([...snap.rows.map((r) => r.d), SELFTEST_DOMAIN]);
    const r = await facilitate(env, (body ?? {}) as FacilitateInput, (d) => known.has(d), request.headers.get("cf-connecting-ip") ?? "unknown");
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if (path === "/facilitate" && request.method === "GET") {
    return Response.json({ facilitator_npub: FACILITATOR_NPUB, facilitator_pubkey: FACILITATOR_PUBKEY, limits: FACILITATE_LIMITS, note: FACILITATE_NOTE,
      usage: "POST JSON {domain, agent_pubkey, need_id?, proof:{type:'preimage',preimage,bolt11}|{type:'zap',receipt}} (bare hashes are refused). Returns a signed 421 for you to publish. Refused once the store has claimed its listing." });
  }
  if (path === "/app" && request.method === "GET") {
    return new Response(renderApp(origin, shell, { mints: cashuMints(env), nwcRelays: nwcRelays(env) }), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": `default-src 'none'; script-src 'self'; connect-src 'self' ${[...new Set([...APP_RELAYS, ...nwcRelays(env), ...cashuMints(env)])].join(" ")}; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'` } });
  }
  if (path === "/auth/challenge" && request.method === "GET") {
    const sec = authSecret(env);
    if (!sec) return Response.json({ ok: false, error: { code: "auth_disabled", message: "login is not configured on this deployment" } }, { status: 503, headers: { "Cache-Control": "no-store" } });
    return Response.json({ ok: true, challenge: makeChallenge(sec), kind: 27235, u: `${origin}/auth/login`, method: "POST", expires_in_s: 120, note: "Sign a kind 27235 event with tags [u, method, challenge] and POST {event} to /auth/login. Never send a key." }, { headers: { "Cache-Control": "no-store" } });
  }
  const sameOrigin = () => { const o = request.headers.get("Origin"); return !o || o === origin || o === `${url.protocol}//${url.host}`; };
  if ((path === "/auth/login" || path === "/auth/logout") && request.method === "POST" && !sameOrigin()) {
    return Response.json({ ok: false, error: { code: "cross_origin", message: "login and logout are same-origin only" } }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  if (path === "/auth/login" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    const r = await login(env.DB, body, { origin, secret: authSecret(env), ip: request.headers.get("cf-connecting-ip") });
    const h = new Headers({ "Cache-Control": "no-store" });
    if (r.cookie) h.set("Set-Cookie", sessionCookie(r.cookie, url.protocol === "https:"));
    return Response.json(r.body, { status: r.status, headers: h });
  }
  if (path === "/auth/me" && request.method === "GET") {
    return Response.json({ pubkey: readSession(authSecret(env), request.headers.get("Cookie")) }, { headers: { "Cache-Control": "no-store" } });
  }
  if (path === "/auth/logout" && request.method === "POST") {
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store", "Set-Cookie": clearCookie(url.protocol === "https:") } });
  }
  if (path === "/feed.json" && request.method === "GET") {
    const f = parseFeedParams(url.searchParams);
    if (!f.ok) return err400("filter", f.message);
    const extra = snap.rows.map((r) => { try { const e = JSON.parse(r.raw_json) as { sig?: string }; return e && typeof e.sig === "string" ? e : null; } catch { return null; } }).filter(Boolean) as never[];
    const items = await readFeed(env.DB, f.value, extra);
    return Response.json({ ...licenseMetaBlock(), count: items.length, items, verified: true, source: "klickymart-d1-index" }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=30", "X-KM-Empty-OK": "1" } });
  }
  // R12-005: in production, rate-limited endpoints refuse to run without the SUBMIT_SALT secret (otherwise every caller
  // shares one "unsalted" bucket). Submissions and /facilitate already refuse on their own.
  if (saltRequiredButMissing(env) && ((path === "/feed/list-check" && request.method === "POST") || (path === "/tip-ready.json" && request.method === "GET")
    || (path.startsWith("/.well-known/lnurlp/") && request.method === "GET") || (path === "/tip/invoice" && request.method === "POST")
    || (path === "/recheck-request" && request.method === "POST")))
    return Response.json({ ok: false, status: "ERROR", error: { code: "not_configured", message: "rate-limit salt (SUBMIT_SALT) not configured" }, reason: "rate-limit salt not configured" }, { status: 503, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  if (path === "/feed/list-check" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    const r = await checkFeedList(env.DB, body, { salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip") });
    return Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
  }
  if (path === "/tip-ready.json" && request.method === "GET") {
    const pks = [...new Set((url.searchParams.get("pubkeys") ?? "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean))];
    if (!pks.length || pks.length > TIP_LIMITS.maxPubkeys || pks.some((p) => !/^[0-9a-f]{64}$/.test(p))) return err400("pubkeys", `1 to ${TIP_LIMITS.maxPubkeys} comma-separated 64-hex pubkeys`);
    const ln = await tipReadyFor(env.DB, pks, { salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip") });
    const allowed = new Set(cashuMints(env));
    const items = await Promise.all(ln.map(async (t) => {
      const c = await nutzapInfoOf(env.DB, t.pubkey);
      const cashu = c ? { mints: c.mints, relays: c.relays, p2pk: c.p2pk, info_id: c.id, mints_reachable_here: c.mints.filter((m) => allowed.has(m)) } : null;
      return { ...t, tip_ready: t.tip_ready || !!cashu, rails: { lightning: t.tip_ready, cashu: !!cashu }, lightning: t.tip_ready ? { addr: t.addr } : null, cashu, ranking_weight: 0 as const };
    }));
    return Response.json({ items, note: "Display only: tip-ready never adds ranking weight. KlickyMart never holds keys or funds.", wallet: `${origin}/wallet#tip-ready` }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" } });
  }
  if (path.startsWith("/.well-known/lnurlp/") && request.method === "GET") {
    const r = await handleLnurlForward(path, url, env, origin, request.headers.get("cf-connecting-ip"), env.SUBMIT_SALT ?? "");
    if (r) return r;
  }
  if (path === "/tip/invoice" && request.method === "POST") {
    const body = await request.json().catch(() => null) as InvoiceInput | null;
    const r = await getInvoice(env.DB, body ?? {}, { salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip") });
    return Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
  }
  if (path === "/tip/receipt" && request.method === "GET") {
    const id = (url.searchParams.get("zap_request") ?? "").toLowerCase(); const zapper = url.searchParams.get("zapper")?.toLowerCase() ?? null;
    if (!/^[0-9a-f]{64}$/.test(id) || (zapper && !/^[0-9a-f]{64}$/.test(zapper))) return err400("zap_request", "zap_request (and optional zapper) must be 64-hex");
    return Response.json(await findReceipt(env.DB, id, zapper), { headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
  }
  if (path === "/tip/nutzaps.json" && request.method === "GET") {
    const ids = (url.searchParams.get("e") ?? "").toLowerCase().split(",").filter(Boolean);
    if (!ids.length || ids.length > 100 || ids.some((x) => !/^[0-9a-f]{64}$/.test(x))) return err400("e", "1 to 100 comma-separated 64-hex event ids");
    const m = await loadNutzaps(env.DB, ids);
    return Response.json({ items: [...m].map(([id, l]) => ({ id, nutzaps: l })), note: "Display only; never ranking weight. Only nutzaps P2PK-locked to the recipient's 10019 key at a mint in that 10019 are listed. sats are always claimed: mint signatures are not checked." }, { headers: { "Cache-Control": "public, max-age=30", "Access-Control-Allow-Origin": "*" } });
  }
  if (path === "/wallet" && request.method === "GET") {
    return new Response(renderWallet(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" } });
  }
  if (path === "/wallet.json" && request.method === "GET") return Response.json({ ...licenseMetaBlock(), ...WALLET_GUIDE }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" } });
  if (path === "/flags.json" && request.method === "GET") {
    const d = url.searchParams.get("domain")?.toLowerCase() || undefined;
    const flags = [...(await readFlagCache(env.DB, d)).values()].filter((f) => f.reasons.length);
    return Response.json({ ...licenseMetaBlock(), domain: d ?? null, ...flagSummary(flags), items: flags.map((f) => ({ ...f, label: `flagged (${f.level}): ${f.reasons.map((r) => r.detail).join("; ")}` })),
      rules: FLAG_RULES, appeal: "Authors can reply to the note with context (we read replies as context) or delete it with NIP-09. Flags never hide or delete a note.",
      report: `POST ${origin}/flag with a signed NIP-56 kind 1984 event: ["e", <note id>, <reason>]` }, { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "public, max-age=60" } });
  }
  if (path === "/flag" && request.method === "POST") {
    const text = await request.text();
    if (text.length > 4096) return Response.json({ ok: false, error: { code: "too_large", message: "report too large" } }, { status: 413 });
    let ev: Ev; try { ev = JSON.parse(text); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: "body must be a signed kind 1984 event" } }, { status: 400 }); }
    const r = await submitReport(env.DB, ev);
    if (r.status === 201) await refreshFlagCache(env.DB, await buildFlagStatic(snap, env));
    return Response.json(r.body, { status: r.status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if ((path === "/tips.json" || path === "/curators.json") && request.method === "GET") {
    const d = url.searchParams.get("domain")?.toLowerCase() || undefined;
    const t = await loadTips(env.DB, d);
    const body = path === "/curators.json"
      ? { curators: curators(t), note: "Curator record: who tipped which agent notes (public NIP-57 zap receipts). Self-zaps excluded." }
      : { domain: d ?? null, per_review: [...t.byNote].map(([id, x]) => ({ id, d: t.noteDomain.get(id) ?? null, author: t.author.get(id) ?? null, ...summarize(x) })), per_reviewer: perReviewer(t),
          weight_rule: "tips add no ranking weight (0) until buyer-trust exists; shown only",
          bonus_rules: { min_sats_per_zap: TIP_BONUS_RULES.MIN_SATS, tipper_history: `a visit note, other public activity we hold, or a key first seen ${TIP_BONUS_RULES.MIN_AGE_S / 86400}+ days ago`, distinct: "each tipper counts once per note", cap: "not in effect: tips add no ranking weight (0) until buyer-trust exists", in_effect: false, tip_weight: 0, display: "every tip is shown (count, sats); bonus tippers are counted but add no weight today" } };
    return Response.json({ ...licenseMetaBlock(), ...body }, { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "public, max-age=60" } });
  }

  if (path === "/reviews" && request.method === "GET") {
    const d = (url.searchParams.get("domain") ?? "").toLowerCase();
    if (!d) return err400("domain", "domain required");
    return Response.json({ ...licenseMetaBlock(), domain: d, a: aTagFor(d), reviews: await getReviews(env.DB, d) }, { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "public, max-age=30" } });
  }

  const altParams = (sp: URLSearchParams | Record<string, unknown>) => {
    const g = (k: string) => (sp instanceof URLSearchParams ? sp.get(k) : (sp[k] as string | undefined)) ?? undefined;
    const guest = g("guest");
    const guestStrict = guest === "confirmed"; // B4: guest=confirmed = confirmed guest checkout only
    return { domain: g("domain") || undefined, category: g("category") || g("q") || undefined, sub: g("sub") || undefined, pay: g("pay") || undefined, guest: guestStrict || guest === "1" || guest === "true" || (guest as unknown) === true, guest_strict: guestStrict,
      include_indirect: ["1", "true"].includes(String(g("include_indirect") ?? g("btc_indirect") ?? "")) || (sp as Record<string, unknown>).include_indirect === true,
      include_blocked: ["1", "true"].includes(String(g("include_blocked") ?? "")) || (sp as Record<string, unknown>).include_blocked === true, limit: g("limit") ? Number(g("limit")) : undefined };
  };

  const addLanded = (body: { items: Record<string, unknown>[] }, zip: string, taxpreOnly = false) => {
    const byD = new Map(snap.rows.map((x) => [x.d, x]));
    for (const it of body.items) { const row = byD.get(String(it.d)); if (row) it.landed = landedFor(parseRaw(row.raw_json), zip); }
    if (taxpreOnly) {
      const tp = (it: Record<string, unknown>) => (it.landed as { tax_shown_before_payment?: boolean | null } | undefined)?.tax_shown_before_payment;
      const before = body.items;
      body.items = before.filter((it) => tp(it) === true);
      const unknown = before.filter((it) => tp(it) == null).length;
      const b = body as Record<string, unknown>;
      b.count = body.items.length; b.total = body.items.length;
      b.taxpre = { observed_true: body.items.length, observed_false: before.filter((it) => tp(it) === false).length, unknown,
        note: body.items.length ? "Only stores where our checkout probe saw sales tax before the payment step." : `No store in this list has been observed showing tax before payment; for ${unknown} of ${before.length} it is unknown (not observed), which does not mean they hide it.` };
    }
  };
  /** Unindexed live-catalog stores are queued for our normal crawl pipeline (robots → terms → public pages). Only the
   * domain + queue time is kept (our own list); no catalog product data is stored. */
  const markPending = async (items: Record<string, any>[]) => {
    const ds = [...new Set(items.filter((i) => i.store?.indexed === false && i.domain).map((i) => String(i.domain).replace(/^www\./, "")))];
    const st = new Map<string, { queued_at: string }>();
    for (const d of ds.slice(0, 30)) {
      // PQ-3: same flag, host filter and daily caps (per-IP + global) as the reviews path; read-only when the flag is off.
      const info = env.PENDING_QUEUE_ENABLED === "true" ? await enqueuePending(env, d, null, request.headers.get("cf-connecting-ip")) : await pendingLookup(env, d);
      if (info.queued_at) st.set(d, { queued_at: info.queued_at });
    }
    for (const i of items) {
      const d = String(i.domain ?? "").replace(/^www\./, ""); const v = st.get(d);
      if (i.store?.indexed === false && v) i.store = { ...i.store, check: "pending check", queued_at: v.queued_at,
        note: "Store not indexed yet. It is queued for KlickyBot's normal check: robots.txt first, then the store's terms (if they ban automation we record that and stop), then public pages only (pay methods incl. Shop Pay/Link, guest checkout, shipping policy). Facts stay null until then." };
      if (i.store?.indexed === false && (i.est_total ?? i.landed?.est_total ?? null) === null) i.quote_hint = `No landed total yet. For the exact delivered price, ask the store's own checkout: Shopify stores publish an agent checkout at https://${d}/.well-known/ucp, whose create_checkout returns subtotal, shipping and tax for an address without placing an order. KlickyMart's crawler reads such quotes for a few stores (it opens a checkout, reads the totals and cancels it; it never places an order). Agents at the payment step can record what they saw with build_experience_note preset=checkout.`;
    }
  };
  /** Why a named store has no product rows (instead of a silent 0). */
  const coverageNote = (domain: string, live: boolean) => {
    const d = domain.toLowerCase().replace(/^www\./, "");
    const row = snap.rows.find((x) => x.d === d || x.d === `www.${d}`);
    const raw = row ? parseRaw(row.raw_json) : null;
    const fb = (raw?.checkout_map as { first_blocker?: { kind?: string; evidence?: string } } | undefined)?.first_blocker;
    const parts = [`0 products for ${d}.`];
    parts.push(row ? `KlickyMart indexes the store (co=${row.co ?? "unknown"}) but has no product offers for it: our offer crawler reads only public structured product data (schema.org JSON-LD or Shopify product JSON), and ${d}'s product pages did not expose readable structured prices to KlickyBot${fb?.kind === "network-error" ? ` (its site also reset our connections: ${fb.evidence ?? "network error"})` : ""}.` : `${d} is not in KlickyMart's index.`);
    parts.push(live ? `It is also absent from the live Shopify Catalog, which only covers Shopify stores; ${d} does not appear there.` : "Add live=1 to also search the live Shopify Catalog (Shopify stores only).");
    return parts.join(" ");
  };
  /** N2: `pay` is the GET /offers ?pay= / MCP find_offers pay= filter. It is applied to the candidate offers BEFORE
   * findOffers ranks and pages them, so count, total and items all describe the filtered set, and both routes share this
   * one code path. Without pay= nothing about the response changes. */
  /** GO-KM-BEACON-4A: refuse live catalog before Shopify or queueDomains. Never a bad_param. */
  const takeLiveCatalog = async (ip: string | null): Promise<{ ok: true } | { ok: false; status: 429 | 503; code: string; message: string }> => {
    if (saltRequiredButMissing(env)) return { ok: false, status: 503, code: "not_configured", message: "rate-limit salt (SUBMIT_SALT) not configured" };
    if (!env.DB) return { ok: false, status: 503, code: "no_db", message: "storage unavailable" };
    const nowMs = Date.now();
    const bucket = ip ? (ipHash(ip, env.SUBMIT_SALT ?? "", nowMs) ?? "noip") : null;
    try {
      const hit = await takeAll(env.DB, liveCatalogLimitKeys(bucket, nowMs), Math.floor(nowMs / 1000));
      if (!hit) return { ok: true };
      return { ok: false, status: 429, code: "rate_limited", message: hit.k.startsWith("live:ip:") ? `max ${LIVE_CATALOG_LIMITS.perIpPerDay} live catalog lookups per network per day` : `max ${LIVE_CATALOG_LIMITS.globalPerDay} live catalog lookups per day` };
    } catch {
      return { ok: false, status: 503, code: "not_configured", message: "rate limit store unavailable" };
    }
  };
  const offersFor = async (q: OfferQuery, live: boolean, pay?: unknown) => {
    const allOffers = await applyMerchantOfferOverrides(await loadCatalogOffers(env), env, { domain: q.domain });
    addKnownBrands(allOffers.map((o) => (o.b ?? "").split(/\s+/)[0] ?? "").filter((w) => w.length >= 3 && !/gift|card|the/i.test(w)));
    const tiers = await loadTiers(env, Math.floor(Date.now() / 1000)); // M4 S4: null unless KM_TRUST_LABELS is on
    const policies = await loadShipPolicies(env, Math.floor(Date.now() / 1000)); // M4 S5: null unless KM_DELIVERED_PRICE is on
    const pays = requestedPayCodes(pay);
    const r = findOffers(pays.length ? offersMatchingPay(snap, origin, allOffers, pays) : allOffers, snap, origin, q, tiers, policies);
    if (r.ok && pays.length) Object.assign(r.body as Record<string, unknown>, payFilterBlock(origin, pays, r.body.total));
    if (r.ok && live && q.q) {
      const liveGate = await takeLiveCatalog(request.headers.get("cf-connecting-ip"));
      if (!liveGate.ok) return { ok: false as const, status: liveGate.status, code: liveGate.code, message: liveGate.message };
      // Page through the live catalog (bounded) until filters leave enough rows. Catalog also gets price/condition natively.
      const want = Math.min(q.limit ?? 10, 50), MAX_PAGES = 4;
      let cursor: string | undefined; let pages = 0, scanned = 0, totalCount: number | null = null;
      const products: unknown[] = []; let lv: { ok: boolean; results?: { products?: unknown[] } } & Record<string, unknown> = { ok: false };
      const cond = q.condition && !q.condition.split(",").includes("unknown") ? (q.condition.split(",").some((c) => c !== "new") ? q.condition.split(",").includes("new") ? undefined : ["secondhand"] : ["new"]) : undefined;
      do {
        lv = await liveCatalogSearch(q.q, q.zip ?? null, origin, fetch, q.domain, { maxMinor: q.max_price ? Math.round(q.max_price * 100) : undefined, condition: cond, cursor, pageSize: 25 }) as typeof lv;
        if (!lv.ok) break;
        pages++; const ps = lv.results?.products ?? []; scanned += ps.length; products.push(...ps);
        const pg = lv.pagination as { has_next_page?: boolean; cursor?: string; total_count?: number } | null;
        totalCount = pg?.total_count ?? totalCount; cursor = pg?.has_next_page ? pg.cursor : undefined;
        const kept = liveItems(products as Parameters<typeof liveItems>[0], snap, origin, q, tiers, policies).items.length;
        if (kept >= want) break;
      } while (cursor && pages < MAX_PAGES);
      if (pages > 0) {
        const li = liveItems(products as Parameters<typeof liveItems>[0], snap, origin, q, tiers, policies);
        const ann = li.items.map((x) => annotate(x, q.q));
        const rel = ann.filter((x) => !x.below_floor); const relDropped = ann.length - rel.length;
        const pf = applyProductFilters(dedupe(rel).rows, { condition: q.condition, type: q.type, brand_strict: q.brand_strict });
        lv = { ...lv, ok: true, items: pf.rows.slice(0, want), filters_applied_after_fetch: [...li.filters_applied_after_fetch, ...(q.condition ? [`condition=${q.condition}`] : []), ...(q.type ? [`type=${q.type}`] : [])],
          dropped_by_filters: li.dropped_by_filters + pf.dropped, dropped_below_relevance_floor: relDropped, condition_unknown_dropped: pf.condition_unknown_dropped, pages_scanned: pages, products_scanned: scanned, catalog_total: totalCount,
          filter_note: `Scanned ${scanned} live products over ${pages} page(s) (max ${MAX_PAGES}); KlickyMart applied ${[...li.filters_applied_after_fetch, ...(q.condition ? ["condition"] : []), ...(q.type ? ["type"] : [])].join(", ") || "no filters"} after fetching (dropped ${li.dropped_by_filters + pf.dropped}); ${relDropped} below the relevance floor (no query word in the title).${pf.rows.length === 0 ? " 0 matches in the scanned pages; this is not proof none exist, try a narrower query." : ""}` };
        delete lv.results; delete lv.pagination; // normalized items only; raw catalog payload is not re-served or stored
        await markPending(lv.items as Record<string, any>[]);
        // M4 S3: domain names only (no result data) go to live_seen_domains when KM_CRAWL_QUEUE is on.
        await queueDomains(env, (lv.items as { domain?: string | null }[]).map((x) => x.domain), Math.floor(Date.now() / 1000));
      }
      (r.body as Record<string, unknown>).live_shopify_catalog = lv;
    }
    if (r.ok && q.q && linkoutsEnabled(env)) (r.body as Record<string, unknown>).linkouts = linkoutsFor(q.q); // M4 S6: static, never fetched
    if (r.ok && q.domain) {
      const b = r.body as { items: unknown[]; live_shopify_catalog?: { items?: unknown[] } };
      if (!b.items.length && !(b.live_shopify_catalog?.items ?? []).length) (r.body as Record<string, unknown>).coverage_note = coverageNote(q.domain, live && !!q.q);
    }
    return r;
  };
  const offerQuery = (g: (k: string) => string | null | undefined): OfferQuery | string => {
    const zip = g("zip"); if (zip && !validZip(zip)) return ZIP_ERROR;
    const cnd = g("condition"); if (cnd && !cnd.split(",").every((c) => (CONDITION_FILTERS as readonly string[]).includes(c))) return `condition must be one or more of ${CONDITION_FILTERS.join(", ")} (unknown = condition not stated or inferable)`;
    const ty = g("type"); if (ty && !ty.split(",").every((c) => (PRODUCT_TYPES as readonly string[]).includes(c))) return `type must be one or more of ${PRODUCT_TYPES.join(", ")}`;
    const mp = g("max_price");
    return { gtin: g("gtin") || undefined, mpn: g("mpn") || undefined, q: g("q") || undefined, domain: g("domain") || undefined, zip: zip || null,
      in_stock: g("in_stock") === "1" || g("in_stock") === "true", max_price: mp ? Number(mp) : undefined, limit: g("limit") ? Number(g("limit")) : undefined,
      condition: g("condition") || undefined, type: g("type") || undefined, brand_strict: g("brand_strict") === "1" || g("brand_strict") === "true" };
  };

  /** One call: a product's landed price at a ZIP (or city-only item search without guessing tax) across indexed offers (+ live Shopify Catalog with live=1). */
  const landedCall = async (g: (k: string) => string | null | undefined) => {
    const rawZip = (g("zip") ?? "").trim();
    const rawCity = (g("city") ?? g("metro") ?? "").trim();
    let zip: string | null = null;
    let city: string | null = null;
    if (rawZip) {
      if (!validZip(rawZip)) return { ok: false as const, param: "zip", message: ZIP_ERROR };
      zip = rawZip;
      city = zipToNearestMetro(rawZip);
    } else if (rawCity) {
      if (/^\d{5}$/.test(rawCity)) {
        if (!validZip(rawCity)) return { ok: false as const, param: "zip", message: ZIP_ERROR };
        zip = rawCity;
        city = zipToNearestMetro(rawCity);
      } else {
        city = resolveCityOrMetro(rawCity);
        if (!city) return { ok: false as const, param: "city", message: "city must be one of the 40 US cities (e.g. New York, Chicago) or a 5-digit US ZIP" };
      }
    } else {
      return { ok: false as const, param: "zip", message: "city=<US city> or zip=<5-digit US ZIP> is required" };
    }
    const url = g("url");
    const q0 = offerQuery((k) => (k === "zip" ? zip : g(k)));
    if (typeof q0 === "string") return { ok: false as const, param: "zip", message: q0 };
    const mlRaw = g("max_landed");
    const maxLanded = mlRaw ? Number(mlRaw) : undefined;
    if (maxLanded !== undefined && !(Number.isFinite(maxLanded) && maxLanded > 0)) return { ok: false as const, param: "max_landed", message: "max_landed must be a positive number (USD delivered total: price + shipping + estimated tax)" };
    const q: OfferQuery = { ...q0, zip, ...(url && !q0.q && !q0.gtin && !q0.mpn ? { domain: hostOf(url) } : {}), limit: Math.min(q0.limit ?? 20, 50) };
    const live = g("live") === "1" || g("live") === "true";
    const r = await offersFor(q, live && !!q.q);
    if (!r.ok) {
      if ("status" in r && (r.status === 429 || r.status === 503)) return { ok: false as const, param: "live", status: r.status, code: r.code, message: r.message };
      return { ok: false as const, param: "q", message: r.message };
    }
    const b = r.body as { items: Record<string, any>[]; live_shopify_catalog?: { items?: Record<string, any>[]; filter_note?: string; ok?: boolean; error?: string } };
    let rows: Record<string, any>[] = [...b.items.map((i) => ({ source: "klickymart-observed", ...i })), ...(b.live_shopify_catalog?.items ?? [])];
    if (url) { const m = rows.filter((i) => String(i.url ?? "").split("?")[0] === url.split("?")[0]); if (m.length) rows = m; }
    const before = rows.length;
    const pf = applyProductFilters(rows.map((i) => (i.source === "klickymart-observed" ? annotate(i, q.q) : i)), { condition: q.condition, type: q.type, brand_strict: q.brand_strict });
    const dd = dedupe(pf.rows); rows = dd.rows;
    if (zip) await attachCheckoutQuotes(rows, zip); // CK-4: before max_landed + sort, same path for HTTP and MCP
    // max_landed = budget on the delivered total (price + shipping + est. tax). Rows whose total is unknown are left out and counted.
    const ml = maxLanded;
    let mlOver = 0, mlUnknown = 0;
    if (ml !== undefined) rows = rows.filter((i) => { const t = i.landed?.est_total; if (typeof t !== "number") { mlUnknown++; return false; } if (t > ml) { mlOver++; return false; } return true; });
    const outliers = flagPriceOutliers(rows);
    const tier = new Map(rows.map((i) => [i, flagRow(i, { usZip: !!(q.zip && validZip(String(q.zip))) })]));
    const key = (i: Record<string, any>) => [tier.get(i)! * 10 + (i.brand_match === "lookalike" ? 2 : 0) + (i.landed?.est_total == null ? 1 : 0), i.landed?.est_total ?? i.price ?? 1e9];
    rows.sort((x, y) => { const a = key(x), c = key(y); return a[0] - c[0] || a[1] - c[1]; });
    const blocked = rows.filter((i) => i.agent_usable === false).length;
    const lvb = b.live_shopify_catalog as Record<string, any> | undefined;
    const condUnknown = pf.condition_unknown_dropped + Number(lvb?.condition_unknown_dropped ?? 0);
    return { ok: true as const, body: { query: { ...q, city, live, ...(maxLanded !== undefined ? { max_landed: maxLanded } : {}) }, zip, city, city_label: city ? metroLabel(city) : null,
      ...(zip ? {} : { city_note: "City search shows item prices without shipping or tax. Add a 5-digit US ZIP for a shipping and tax estimate." }),
      max_price_applies_to: "item price only (before shipping and tax); use max_landed for a delivered-total budget",
      ...(maxLanded !== undefined ? { max_landed_applies_to: "est_total = price + shipping + estimated sales tax at this ZIP; rows with an unknown est_total are left out", dropped_by_max_landed: { over_budget: mlOver, total_unknown: mlUnknown } } : {}), state: zip ? zipToState(zip) : null, count: rows.length, items: rows,
      ranking: "stores an agent can use first (agent_usable true: our probe confirmed add-to-cart or reached the payment step), then stores not checked or not confirmed yet, then stores that may not ship to the US (with a US ZIP), then price outliers, then stores an agent must not use (blocked-tos, agents-not-welcome, error) last; within each, rows with a known landed total first (cheapest first), then by item price; brand look-alikes (e.g. 'B0SE') after their group. est_total is null unless price, shipping and tax are all known",
      agent_usable_note: "Every row has agent_usable (true / false / null = store not checked yet), store_status and flags[]. Rows with agent_usable=false are listed so you know they exist, not as options.",
      not_usable_rows: blocked, price_outliers: outliers,
      deduped: dd.removed, dropped_by_product_filters: pf.dropped, scanned_rows: before,
      ...(q.condition ? { condition_unknown_dropped: condUnknown, ...(condUnknown && !q.condition.split(",").includes("unknown") ? { condition_hint: `${condUnknown} row(s) with condition not stated were left out; add ",unknown" (e.g. condition=${q.condition},unknown) to include them` } : {}) } : {}),
      ...(lvb && lvb.pages_scanned !== undefined ? { pages_scanned: lvb.pages_scanned, products_scanned: lvb.products_scanned, dropped_below_relevance_floor: lvb.dropped_below_relevance_floor ?? 0 } : {}),
      ...(rows.length === 0 && q.domain ? { coverage_note: coverageNote(q.domain, live) } : {}),
      ...(b.live_shopify_catalog ? { live: { ok: b.live_shopify_catalog.ok, error: b.live_shopify_catalog.error, filter_note: b.live_shopify_catalog.filter_note, pages_scanned: lvb?.pages_scanned ?? null, products_scanned: lvb?.products_scanned ?? null, source: "Results from Shopify Catalog (live, not cached or stored by KlickyMart)" } } : {}) } };
  };
  if ((path === "/chart.json" || path === "/chart") && request.method === "GET") {
    const aggs = await loadAggregates(env.DB, undefined, Date.now(), { inStoreOnly: inStoreOnly(snap) });
    const ch = buildChart(snap, aggs, { limit: Number(url.searchParams.get("limit") ?? 50) || 50, category: url.searchParams.get("category") ?? undefined });
    if (path === "/chart") return new Response(renderChart(origin, shell, ch), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    const st = aggs.get(SELFTEST_DOMAIN);
    const tch = await allTiers();
    for (const it of ch.items as unknown as Record<string, unknown>[]) Object.assign(it, tierFields(tch.get(String(it.d ?? it.domain ?? ""))));
    return Response.json({ ...licenseMetaBlock(), count: ch.items.length, method: ch.method, community_stores: aggs.size, flags: { flagged_notes: [...aggs.values()].reduce((a, x) => a + (x.flags?.flagged_notes ?? 0), 0), url: `${origin}/flags.json` }, items: ch.items, ...(st ? { selftest: { d: SELFTEST_DOMAIN, note: "KlickyMart ingest self-test (fake .invalid domain); not ranked", community: st } } : {}) }, { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "public, max-age=60" } });
  }
  if (path === "/report/template" && request.method === "GET") {
    const args: Record<string, unknown> = Object.fromEntries(url.searchParams.entries());
    for (const k of ["pay_offered", "walls", "steps"]) if (typeof args[k] === "string") args[k] = String(args[k]).split(",");
    const d = String(args.domain ?? "").toLowerCase().replace(/^www\./, "");
    const t = experienceTemplate(args, aTagFor(d));
    if (!t.ok) return err400(t.code === "region_too_precise" ? "region" : t.code === "missing_domain" ? "domain" : t.code.replace(/^bad_/, ""), t.message);
    return Response.json({ ...t.value, param_help: TEMPLATE_HELP }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }
  if (path === "/report" && request.method === "GET") {
    const ex = experienceTemplate({ domain: "example.com", depth: "browse", basis: "directory", guest: "unknown", account_required: "unknown", pay_offered: ["card", "ln", "spay"], region: "100", agent: "my-agent/1.0", narrative: "EXAMPLE ONLY, written from KlickyMart data with no visit. Set basis=visit and a deeper depth only for what you actually did." }, aTagFor("example.com"));
    return new Response(renderReport(origin, shell, ex.ok ? JSON.stringify(ex.value.unsigned_event, null, 1) : ""), { headers: { "Content-Type": "text/html; charset=utf-8",
      // In-browser signing page: scripts only from this origin, network only to this origin and wss:// relays, no framing.
      // Strict: no inline script (none on this page, so no hashes needed); scripts only from this origin (the pinned,
      // SRI-checked nostr-tools bundle and km-report-sign.js); network only to this origin and the listed relays.
      "Content-Security-Policy": `default-src 'none'; script-src 'self'; connect-src 'self' ${REPORT_RELAYS.join(" ")}; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'`,
      "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" } });
  }
  if (path === "/pending.json" && request.method === "GET") {
    // Our own queue of store domains surfaced by live results that we haven't checked yet (domain + queue time only).
    const out: { domain: string; queued_at: string | null }[] = [];
    if (env.PENDING_QUEUE_ENABLED !== "true") return Response.json({ count: 0, items: [], disabled: true, note: "Pending-crawl queue is disabled." }, { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "no-store" } });
    try {
      const l = env.KV ? await env.KV.list({ prefix: "pending:", limit: 1000 }) : { keys: [] as { name: string }[] };
      for (const k of l.keys) { const d = k.name.slice(8); if (!snap.rows.some((x) => x.d === d || x.d === `www.${d}`)) out.push({ domain: d, queued_at: ((await env.KV.get<{ queued_at: string }>(k.name, "json")) ?? { queued_at: null }).queued_at }); }
    } catch { /* KV optional */ }
    return Response.json({ count: out.length, items: out, note: "Store domains seen in live Shopify Catalog results that KlickyMart has not checked yet. KlickyBot checks them in order: robots.txt, then the store's terms (a ban is recorded as the fact and the store is not crawled), then public pages only. No catalog product data is kept." }, { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "no-store" } });
  }
  // Agent-observed shipping/tax from shopping-experience notes. Kept beside (never merged into) the crawl/policy figures.
  const attachObserved = async (body: Record<string, unknown>) => {
    const items = (body.items as Record<string, unknown>[] | undefined) ?? [];
    const ds = [...new Set(items.map((i) => String(i.d ?? i.domain ?? i.store ?? "")).filter(Boolean))].slice(0, 50);
    const aggs = ds.length ? await loadAggregates(env.DB, ds, Date.now(), { inStoreOnly: inStoreOnly(snap) }) : new Map();
    const obs: Record<string, unknown> = {};
    for (const [d, a] of aggs) obs[d] = { source: "observed by agents (Nostr kind 422 notes)", keys: a.keys, corroborated: a.corroborated, shipping_usd: a.observed.shipping_usd, tax_rate_pct: a.observed.tax_rate_pct, latest: a.latest_at };
    body.observed_by_agents = { note: "Separate from landed totals above, which come from KlickyMart's crawl and store policies. Corroborated means 2+ distinct keys.", stores: obs };
  };
  const quoteSeeds = quoteSeedKeys(env.CRAWLER_PUBKEY_HEX, crawlerHex, env.SITE_ZAP_PUBKEY_HEX);
  const indexedSet = new Set(snap.rows.map((x) => String(x.d).toLowerCase().replace(/^www\./, "")));
  const attachCheckoutQuotes = async (rows: Record<string, any>[], zip: string) => {
    if (env.CHECKOUT_QUOTES_ENABLED !== "true") return;
    if (!/^\d{5}$/.test(zip)) return; const z3 = zip.slice(0, 3);
    await applyQuotesToRows(rows, z3, (d) => indexedSet.has(d), (d) => loadCheckoutQuotes(env.DB, d, z3, quoteSeeds), (d) => `${origin}/landed/notes?domain=${encodeURIComponent(d)}&zip3=${z3}`);
  };
  if (path === "/landed/notes" && request.method === "GET") {
    if (env.CHECKOUT_QUOTES_ENABLED !== "true") return Response.json({ ok: false, disabled: true, notes: [], note: "Checkout-quote corroboration is disabled." }, { status: 404, headers: apiHeaders(snap.version, 0) });
    const d = (url.searchParams.get("domain") ?? "").toLowerCase().replace(/^www\./, ""); const z3 = url.searchParams.get("zip3") ?? "";
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return err400("domain", "domain is required");
    if (!/^\d{3}$/.test(z3)) return err400("zip3", "zip3 must be 3 digits (KlickyMart never takes a full ZIP here)");
    if (!validZip3(z3)) return err400("zip3", "zip3 is not an assigned US ZIP prefix");
    const agg = await loadCheckoutQuotes(env.DB, d, z3, quoteSeeds);
    const ts = new Map<string, number>();
    if (agg) for (const n of agg.notes) ts.set(n.id, Date.parse(n.day + "T00:00:00Z") / 1000);
    return Response.json(agg ? publicQuoteView(agg, ts) : { d, zip3: z3, keys_counting: 0, corroborated: false, status: "no checkout notes", notes: [], rules: CHECKOUT_RULES }, { headers: apiHeaders(snap.version, 0) });
  }
  if (path === "/landed" && request.method === "GET") {
    const wantsHtml = url.searchParams.get("format") === "html" || (accept0.includes("text/html") && url.searchParams.get("format") !== "json");
    const isLive = url.searchParams.get("live") === "1" || url.searchParams.get("live") === "true";
    const r = await landedCall((k) => url.searchParams.get(k));
    if (!r.ok) {
      if ("status" in r && (r.status === 429 || r.status === 503)) return Response.json({ ok: false, error: { code: r.code, message: r.message } }, { status: r.status, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
      if (!wantsHtml) return err400(r.param, r.message);
      return new Response(renderLandedGoods(origin, shell, { ok: false, param: r.param, message: r.message, q: url.searchParams.get("q") ?? "", place: url.searchParams.get("city") ?? url.searchParams.get("zip") ?? "" }, { version: snap.version, tsMin: snap.meta.ts_min, tsMax: snap.meta.ts_max }), { status: 400, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    await attachObserved(r.body as Record<string, unknown>);
    const body = { ...licenseMetaBlock(), ...r.body };
    if (wantsHtml) return new Response(renderLandedGoods(origin, shell, { ok: true, body }, { version: snap.version, tsMin: snap.meta.ts_min, tsMax: snap.meta.ts_max }), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": isLive ? "no-store" : "public, max-age=60" } });
    return Response.json(body, { headers: { ...apiHeaders(snap.version, 0), ...(isLive ? { "Cache-Control": "no-store" } : {}) } });
  }

  if (path === "/offers" && request.method === "GET") {
    const q = offerQuery((k) => url.searchParams.get(k));
    if (typeof q === "string") return err400("zip", q);
    const live = url.searchParams.get("live") === "1";
    const r = await offersFor(q, live, url.searchParams.get("pay"));
    if (!r.ok) {
      if ("status" in r && (r.status === 429 || r.status === 503)) return Response.json({ ok: false, error: { code: r.code, message: r.message } }, { status: r.status, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
      return err400("q", r.message);
    }
    // GO-KM-TIPS-ZERO-R6-F1A A2 / R6 N2: GET /offers takes pay= (the same filter MCP find_offers has always applied), so the
    // documented param and the MCP tool ("same as GET /offers") really do the same thing: store.pay only, unobserved left out,
    // applied before the page limit inside offersFor.
    const body = r.body as Record<string, unknown>;
    // Shopify Catalog results must never be cached or stored: live responses are no-store end to end.
    return Response.json({ ...licenseMetaBlock(), ...body }, { headers: { ...apiHeaders(snap.version, 0), ...(live ? { "Cache-Control": "no-store" } : {}) } });
  }

  if (path === "/recheck-request" && request.method === "POST") {
    const raw = await request.text();
    if (raw.length > 4096) return Response.json({ ok: false, error: { code: "too_large", message: "body too large" } }, { status: 413, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return Response.json({ ok: false, error: { code: "bad_json", message: "body must be JSON" } }, { status: 400, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } }); }
    const r = await handleFlagStale(env.DB, body, flagCtx());
    return Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", ...(r.status === 429 ? { "Retry-After": "3600" } : {}) } });
  }
  if (path === "/recheck" && (request.method === "GET" || request.method === "POST")) {
    const d = (url.searchParams.get("domain") ?? "").trim().toLowerCase().replace(/^www\./, "");
    const row = snap.rows.find((x) => x.d === d || x.d === `www.${d}`);
    if (!row) return err400("domain", "recheck only works for domains already in the index");
    const out = await recheck(env.DB, row.d, Math.floor(Date.now() / 1000), fetch, saltCtx());
    if (out && typeof out === "object" && "refused" in out && out.refused) {
      return Response.json({ ok: false, error: { code: out.error, message: out.reason } }, { status: out.status, headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", ...(out.status === 429 ? { "Retry-After": "3600" } : {}) } });
    }
    return Response.json(out, { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "no-store" } });
  }

  if (path === "/alternatives" && request.method === "GET") {
    const taxpre = url.searchParams.get("taxpre") === "1";
    const azip = url.searchParams.get("zip");
    if (taxpre && azip === null) return err400("taxpre", "taxpre=1 needs zip=<5-digit US ZIP>");
    const ap = altParams(url.searchParams);
    const r = findAlternatives(snap, origin, taxpre ? { ...ap, limit: 500 } : ap);
    if (!r.ok) return err400("domain", r.message);
    if (azip !== null) {
      if (!validZip(azip)) return err400("zip", "zip must be a 5-digit US ZIP code");
      addLanded(r.body as { items: Record<string, unknown>[] }, azip, taxpre);
      if (taxpre) { const b = r.body as { items: unknown[]; count?: number }; b.items = b.items.slice(0, ap.limit ?? 20); b.count = b.items.length; }
    }
    if (url.searchParams.get("format") === "html") {
      return new Response(renderAlternatives(origin, r.body, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return Response.json({ ...licenseMetaBlock(), ...r.body }, { headers: apiHeaders(snap.version, 0) });
  }

  if (path === "/check" && request.method === "GET") {
    const trustParam = url.searchParams.get("trust");
    const fallbackParam = url.searchParams.get("fallback");
    const personalized = trustParam !== null || fallbackParam !== null;
    const privateHeaders = { "Cache-Control": "private, no-store", "Access-Control-Allow-Origin": "*" };
    const many = url.searchParams.get("domains");
    if (many !== null) {
      if (trustParam !== null || fallbackParam !== null) {
        return Response.json({ error: { code: "bad_param", message: "trust and fallback are only supported on single-domain /check?domain=...", param: "domains" } }, { status: 400, headers: privateHeaders });
      }
      // Batch: up to 10 stores in one call (e.g. a user's saved stores). Same facts as single /check, without alternatives.
      const ds = [...new Set(many.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean))];
      if (!ds.length || ds.length > 10) return err400("domains", "domains= takes 1 to 10 comma-separated store domains");
      const zipB = url.searchParams.get("zip");
      if (zipB !== null && !validZip(zipB)) return err400("zip", ZIP_ERROR);
      const items = ds.map((d) => {
        const c = checkDomain(snap, d, origin);
        if (!c.ok) return { domain: d, error: c.message };
        const row = snap.rows.find((r) => r.d === c.body.domain);
        if (zipB && row) c.body.landed = landedFor(parseRaw(row.raw_json), zipB);
        return c.body;
      });
      const tb = await tiersFor(items.map((x) => String((x as { domain?: unknown }).domain ?? "")));
      for (const x of items as Record<string, unknown>[]) if (!x.error && x.verdict !== "not-in-index") Object.assign(x, checkTrustFields(x, tierFields(tb.get(String(x.domain)))));
      await queueCheckDemand(items as Record<string, unknown>[]);
      return Response.json({ ...licenseMetaBlock(), count: items.length, items }, { headers: apiHeaders(snap.version, 0) });
    }
    if (personalized) {
      const domainRawP = url.searchParams.get("domain");
      const checkFormatP = url.searchParams.get("format");
      const checkAcceptP = request.headers.get("Accept") ?? "";
      const wantsHtmlP = checkFormatP === "html" || (checkAcceptP.includes("text/html") && checkFormatP !== "json");
      if ((domainRawP === null || domainRawP.trim() === "") && wantsHtmlP) {
        return new Response(renderCheckPrompt(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "Vary": "Accept" } });
      }
      const parsedTrust = parseTrustQuery(trustParam);
      if (!parsedTrust.ok) return Response.json({ error: { code: "bad_param", message: parsedTrust.message, param: "trust" } }, { status: 400, headers: privateHeaders });
      const parsedFb = parseFallback(fallbackParam);
      if (!parsedFb.ok) return Response.json({ error: { code: "bad_param", message: parsedFb.message, param: "fallback" } }, { status: 400, headers: privateHeaders });
      const limited = await takeTrustCheck(env.DB, { salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip"), coord: trustParam ?? `fallback=${fallbackParam}`, productionSaltMissing: saltRequiredButMissing(env) });
      if (!limited.ok) return Response.json({ ok: false, error: { code: limited.status === 429 ? "rate_limited" : "not_configured", message: limited.message } }, { status: limited.status, headers: { ...privateHeaders, ...(limited.status === 429 ? { "Retry-After": "3600" } : {}) } });
      const resolved = await resolveSwarm(env.DB, snap, domainRawP ?? "", parsedTrust.trust, parsedFb.fallback, crawlerHex);
      if (!resolved.ok) return Response.json({ error: { code: "bad_param", message: resolved.message, param: "domain" } }, { status: resolved.status, headers: privateHeaders });
      if (resolved.mode === "not-in-swarm") {
        const body = { ...licenseMetaBlock(), ...resolved.body, swarm: resolved.swarm };
        if (checkFormatP === "html") return new Response(renderCheckResult(origin, body, shell), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" } });
        return Response.json(body, { headers: { ...apiHeaders(snap.version, 0), ...privateHeaders } });
      }
      const factSnap = resolved.mode === "swarm" ? snapWithSwarmRow(snap, resolved.row) : snap;
      const swarmRes = checkDomain(factSnap, domainRawP ?? "", origin);
      if (!swarmRes.ok) return Response.json({ error: { code: "bad_param", message: swarmRes.message, param: "domain" } }, { status: 400, headers: privateHeaders });
      swarmRes.body.swarm = resolved.swarm;
      const zipP = url.searchParams.get("zip");
      if (zipP !== null && !validZip(zipP)) return Response.json({ error: { code: "bad_param", message: "zip must be a 5-digit US ZIP code", param: "zip" } }, { status: 400, headers: privateHeaders });
      if (zipP && swarmRes.body.verdict !== "not-in-index") {
        const row = factSnap.rows.find((r) => r.d === swarmRes.body.domain);
        if (row) swarmRes.body.landed = landedFor(parseRaw(row.raw_json), zipP);
      }
      if (swarmRes.body.verdict !== "not-in-index") {
        const rv = await getReviews(env.DB, String(swarmRes.body.domain), 0);
        if (swarmRes.body.verdict !== "reachable" || swarmRes.body.agent_ordering) {
          const alt = findAlternatives(snap, origin, { domain: String(swarmRes.body.domain), limit: 5 });
          if (alt.ok) swarmRes.body.alternatives = { categories: alt.body.categories, items: alt.body.items, more: `${origin}/alternatives?domain=${swarmRes.body.domain}` };
        }
        swarmRes.body.community = await getCommunity(env.DB, String(swarmRes.body.domain), crawlerHex, inStoreOnly(snap));
        const ex = (await loadAggregates(env.DB, [String(swarmRes.body.domain)], Date.now(), { inStoreOnly: inStoreOnly(snap) })).get(String(swarmRes.body.domain));
        swarmRes.body.community_experience = ex ? { ...ex, source: "Nostr shopping-experience notes", chart: `${origin}/chart`, flags_url: `${origin}/flags.json?domain=${swarmRes.body.domain}` } : { source: "Nostr shopping-experience notes", keys: 0, note: "No agent has posted a shopping-experience note for this store yet.", report: `${origin}/report` };
        swarmRes.body.reviews = { count: rv.count, avg_rating_5: rv.avg_rating_5, url: `${origin}/reviews?domain=${swarmRes.body.domain}`, review_a_tag: aTagFor(String(swarmRes.body.domain)) };
        Object.assign(swarmRes.body, checkTrustFields(swarmRes.body, tierFields((await tiersFor([String(swarmRes.body.domain)])).get(String(swarmRes.body.domain)))));
      }
      if (checkFormatP === "html") return new Response(renderCheckResult(origin, swarmRes.body, shell), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" } });
      return Response.json({ ...licenseMetaBlock(), ...swarmRes.body }, { headers: { ...apiHeaders(snap.version, 0), ...privateHeaders } });
    }
    const domainRaw = url.searchParams.get("domain");
    const checkFormat = url.searchParams.get("format");
    const checkAccept = request.headers.get("Accept") ?? "";
    const wantsCheckHtml = checkFormat === "html" || (checkAccept.includes("text/html") && checkFormat !== "json");
    // A browser click on "Check a domain" has no domain. Show the form. JSON and API callers stay on 400.
    if ((domainRaw === null || domainRaw.trim() === "") && wantsCheckHtml) {
      return new Response(renderCheckPrompt(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60", "Vary": "Accept" } });
    }
    const res0 = checkDomain(snap, domainRaw ?? "", origin);
    if (!res0.ok) return err400("domain", res0.message);
    const res = res0;
    const zipQ = url.searchParams.get("zip");
    if (zipQ !== null && !validZip(zipQ)) return err400("zip", "zip must be a 5-digit US ZIP code");
    if (zipQ && res.body.verdict !== "not-in-index") {
      const row = snap.rows.find((r) => r.d === res.body.domain);
      if (row) res.body.landed = landedFor(parseRaw(row.raw_json), zipQ);
    }
    if (res.body.verdict !== "not-in-index") {
      const rv = await getReviews(env.DB, String(res.body.domain), 0);
      if (res.body.verdict !== "reachable" || res.body.agent_ordering) {
        const alt = findAlternatives(snap, origin, { domain: String(res.body.domain), limit: 5 });
        if (alt.ok) res.body.alternatives = { categories: alt.body.categories, items: alt.body.items, more: `${origin}/alternatives?domain=${res.body.domain}` };
      }
      res.body.community = await getCommunity(env.DB, String(res.body.domain), crawlerHex, inStoreOnly(snap));
      const ex = (await loadAggregates(env.DB, [String(res.body.domain)], Date.now(), { inStoreOnly: inStoreOnly(snap) })).get(String(res.body.domain));
      res.body.community_experience = ex ? { ...ex, source: "Nostr shopping-experience notes", chart: `${origin}/chart`, flags_url: `${origin}/flags.json?domain=${res.body.domain}` } : { source: "Nostr shopping-experience notes", keys: 0, note: "No agent has posted a shopping-experience note for this store yet.", report: `${origin}/report` };
      res.body.reviews = { count: rv.count, avg_rating_5: rv.avg_rating_5, url: `${origin}/reviews?domain=${res.body.domain}`, review_a_tag: aTagFor(String(res.body.domain)) };
    }
    if (res.body.verdict !== "not-in-index") Object.assign(res.body, checkTrustFields(res.body, tierFields((await tiersFor([String(res.body.domain)])).get(String(res.body.domain)))));
    else {
      const qs = await queuedStatus(env.DB, String(res.body.domain ?? url.searchParams.get("domain") ?? ""));
      if (qs.queued) Object.assign(res.body, { queued: true, trust_tier: "unverified", trust_label: "Unverified · community-submitted", src: "community", submission: `${origin}/submit/${qs.submission}`, crawl_state: qs.state });
      else if (typeof res.body.submit !== "string") {
        res.body.submit = `${origin}/submit`;
        res.body.mcp_tool = "submit_store";
      }
      try { const pd = String(res.body.domain ?? "").replace(/^www\./, ""); const pv = env.KV ? await env.KV.get<{ queued_at: string }>(`pending:${pd}`, "json") : null;
        if (pv) Object.assign(res.body, { pending_crawl: { status: "pending check", queued_at: pv.queued_at, note: "Surfaced by a live search or an agent's note; KlickyBot will check robots.txt first, then terms, then public pages." }, community_notes: `${origin}/reviews?domain=${pd}` }); } catch { /* KV optional */ }
    }
    await queueCheckDemand([res.body]);
    if (url.searchParams.get("format") === "html") {
      return new Response(renderCheckResult(origin, res.body, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return Response.json({ ...licenseMetaBlock(), ...res.body }, { headers: apiHeaders(snap.version, 0) });
  }

  if (path === "/stats/ingest.json" && request.method === "GET") {
    const body = await ingestStats(env.DB, crawlerHex, relayList(env.RELAY_URLS)) as Record<string, unknown>;
    if (!(env.LIVE_INGEST === "1" || env.LIVE_INGEST === "true")) body.live = { disabled: true };
    else if (env.INGESTER) {
      try { body.live = await (await env.INGESTER.get(env.INGESTER.idFromName("main")).fetch("https://ingester/status")).json(); } catch { body.live = null; }
    }
    body.note = INGEST_NOTE;
    return Response.json(body, { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "no-store" } });
  }

  if (path === "/stats/agents.json" && request.method === "GET") {
    return Response.json(await agentStats(env.DB), { headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "public, max-age=30" } });
  }

  if (path === "/open-store/keys" && request.method === "GET") return keyRecordsRoute(env);
  if (path.startsWith("/open-store/") && request.method === "GET" && signedResultsEnabled(env)) return openStoreRoute(path, url, env);

  if (path === "/q" && request.method === "GET") {
    const qsp = new URLSearchParams(url.searchParams); qsp.delete("min_trust");
    const validated = validateQueryParams(qsp);
    if (!validated.ok) return err400(validated.param, validated.message);
    const minTrust = url.searchParams.get("min_trust");
    if (minTrust && !(TIERS as readonly string[]).includes(minTrust)) return err400("min_trust", "min_trust is flagged | unverified | seen | verified");
    const result = querySnapshot(await trustSnap(minTrust), validated.params);
    const tq = await allTiers();
    const items = result.items.map((r) => ({ ...rowToCompact(r, origin), guest: guestField(r.guest), ...tierFields(tq.get(r.d)) }));
    const emptyNote = linkEmptyNote(origin, validated.params.pay, result.total);
    const body = {
      ...licenseMetaBlock(),
      version: snap.version,
      total: result.total,
      count: result.count,
      next: result.next,
      filter_ms: result.filter_ms,
      ...(validated.params.guest !== undefined ? { guest_filter: { guest: validated.params.guest === 1 ? true : false, strict: !!validated.params.guest_strict, note: validated.params.guest_strict ? "guest=confirmed: only stores CONFIRMED to allow guest checkout (guest true); unknown and account-required stores are both dropped" : validated.params.guest === 1 ? "guest=1: stores known to REQUIRE an account are dropped; unknown guest status is kept (guest null) and ranked after confirmed-guest stores. Add strict=1 via guest=confirmed for guest=true only." : "guest=0: only stores known to require an account" } } : {}),
      items,
      // Audit #32: an empty Link result says why and where to go instead.
      ...(emptyNote ? { empty_note: emptyNote } : {}),
    };
    if (url.searchParams.get("format") === "ndjson") {
      const stream = new ReadableStream({
        start(controller) {
          for (const item of items) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(item) + "\n"));
          }
          controller.close();
        },
      });
      return new Response(stream, { headers: { ...apiHeaders(snap.version, result.filter_ms), "Content-Type": "application/x-ndjson" } });
    }
    const format = url.searchParams.get("format");
    const accept = request.headers.get("Accept") ?? "";
    const wantsHtml = format === "html" || (accept.includes("text/html") && format !== "json");
    if (wantsHtml) {
      return new Response(
        renderQueryResults(snap, origin, url.searchParams, result.items, result.total, shell),
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" } },
      );
    }
    return Response.json(body, { headers: apiHeaders(snap.version, result.filter_ms) });
  }

  if (path === "/agent-native.json" && request.method === "GET") {
    return Response.json({ ...licenseMetaBlock(), version: snap.version, ...agentNativeSummary() }, {
      headers: { ...apiHeaders(snap.version, 0), "Cache-Control": "public, max-age=300" },
    });
  }

  if (path === "/summary.json" && request.method === "GET") {
    const summary = buildSummaryJson(snap);
    return Response.json(summary, {
      headers: {
        ...apiHeaders(snap.version, 0),
        "Cache-Control": "public, max-age=30, stale-while-revalidate=120",
      },
    });
  }

  if (path.startsWith("/records/") && request.method === "GET") {
    const domain = decodeURIComponent(path.slice("/records/".length)).toLowerCase();
    const row = snap.rows.find((r) => r.d === domain);
    if (!row) {
      return Response.json(
        { error: { code: "not_found", message: "record not found" }, did_you_mean: suggestDomains(snap.rows, domain) },
        { status: 404, headers: apiHeaders(snap.version, 0) },
      );
    }
    const raw = parseRaw(row.raw_json);
    return Response.json(
      {
        ...licenseMetaBlock(),
        record: raw,
        derived: { ...rowToCompact(row, origin), ...tierFields((await tiersFor([domain])).get(domain)) },
        explain: { ...checkExtras(row, raw), checkout_depth: checkoutOf(row, raw) },
        nostr: { kind: NOSTR_KIND_CRAWL_RECORD, d: domain, event_id: null, a: aTagFor(domain) },
        reviews: await getReviews(env.DB, domain),
        community: await getCommunity(env.DB, domain, crawlerHex, inStoreOnly(snap)),
      },
      { headers: apiHeaders(snap.version, 0) },
    );
  }

  if (path.startsWith("/merchant/") && request.method === "GET") {
    const domain = decodeURIComponent(path.slice("/merchant/".length)).toLowerCase();
    const row = snap.rows.find((r) => r.d === domain);
    if (!row) return new Response(render404(origin, shell), { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } });
    if (request.headers.get("Accept")?.includes("text/html")) {
      const badge = tierBadgeHtml((await tiersFor([row.d])).get(row.d));
      const rvs = await getReviews(env.DB, domain);
      const tipped = await tippedFor(env.DB, domain, (rvs?.items ?? []).map((x) => x.id));
      return new Response(renderMerchant(row, origin, shell, rvs, aTagFor(domain), await getCommunity(env.DB, domain, crawlerHex, inStoreOnly(snap)), tipped).replace(H1_RE, (m) => spliceBadge(m, badge)), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" } });
    }
    return handleRequest(new Request(`${origin}/records/${domain}`, request), env);
  }

  if (path === "/export.ndjson" && request.method === "GET") {
    const validated = validateQueryParams(url.searchParams);
    if (!validated.ok) return err400(validated.param, validated.message);
    const probe = querySnapshot(snap, { ...validated.params, limit: 1 });
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        let cursor: string | undefined;
        do {
          const page = querySnapshot(snap, { ...validated.params, limit: 500, cursor });
          for (const row of page.items) {
            controller.enqueue(encoder.encode(row.raw_json + "\n"));
          }
          cursor = page.next ?? undefined;
        } while (cursor);
        controller.close();
      },
    });
    return new Response(stream, {
      headers: {
        ...apiHeaders(snap.version, probe.filter_ms),
        "Content-Type": "application/x-ndjson",
        "Content-Disposition": "inline",
        "Cache-Control": "public, max-age=300",
      },
    });
  }

  if (path === "/stats" && request.method === "GET") {
    const stats = computeStats(snap.rows);
    const landscape = landscapeFromSnapshot(snap);
    const landscape_inputs = landscapeFormulaInputs(snap.rows);
    return Response.json(
      {
        ...licenseMetaBlock(),
        ...stats,
        landscape,
        landscape_inputs,
        preview_data: shell.previewData,
        version: snap.version,
        generated_at: new Date().toISOString(),
      },
      { headers: apiHeaders(snap.version, 0) },
    );
  }

  const activeFlags = (): OpenApiFlags => ({
    takedown: takedownEnabled(env),
    keyRecords: keyRecordsEnabled(env),
    signedResults: signedResultsEnabled(env),
    snapshotDigest: snapshotDigestEnabled(env),
    checkoutQuotes: env.CHECKOUT_QUOTES_ENABLED === "true",
    pendingQueue: env.PENDING_QUEUE_ENABLED === "true",
    facilitate: facilitationEnabled(env),
    arbitration: arbitrationEnabled(env),
  });

  if (path === "/changelog.json" && request.method === "GET") {
    return Response.json(
      {
        ...licenseMetaBlock(),
        categories: CHANGELOG_CATEGORIES,
        entries: CHANGELOG_ENTRIES,
        version: snap.version,
      },
      { headers: apiHeaders(snap.version, 0) },
    );
  }

  if (path === "/report/state.json" && request.method === "GET") {
    return Response.json(
      {
        ...licenseMetaBlock(),
        ...computeStateReport(snap.rows, snap.version, origin),
      },
      { headers: apiHeaders(snap.version, 0) },
    );
  }

  if (path === "/openapi.json") {
    return Response.json(buildOpenApi(origin, activeFlags()), { headers: apiHeaders(snap.version, 0) });
  }

  // Site-audit 10-31 P2: markdown for agents (Accept: text/markdown on / or /about, or /index.md) and security.txt.
  if (request.method === "GET" && (path === "/index.md" || (path === "/" && negotiateHome(request.headers.get("accept")) === "markdown") || (path === "/about" && /text\/markdown/i.test(request.headers.get("accept") ?? "")))) {
    const md = await (await handleRequest(new Request(`${origin}/llms.txt`), env)).text();
    return new Response(md, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Vary": "Accept", "Access-Control-Allow-Origin": "*", "Link": `<${origin}/>; rel="canonical"` } });
  }
  if (path === "/.well-known/security.txt") {
    const exp = new Date(Date.now() + 180 * 86400e3).toISOString().slice(0, 10);
    return new Response(`Contact: mailto:${env.CONTACT || "bot@klickymart.com"}\nContact: https://github.com/FloppyKit/klickymart/security/advisories/new\nExpires: ${exp}T00:00:00.000Z\nPreferred-Languages: en\nCanonical: ${origin}/.well-known/security.txt\n`, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (path === "/llms.txt") {
    const relays = (env.RELAY_URLS ?? "").replace(/[\[\]"]/g, "").split(",").map((x) => x.trim()).filter(Boolean);
    return new Response(withLlmsLinks(buildLlmsCompact(origin, env.CONTACT || "bot@klickymart.com", relays, siteTipAddress(env), mcpListOpts), origin, listedMcpTools(mcpListOpts).length), { headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" } });
  }

  if (path === "/llms-full.txt") {
    // Site-audit 10-31 + Beacon Step 1: full reference guide, then every MCP tool with its input schema, then the API path list.
    const relays = (env.RELAY_URLS ?? "").replace(/[\[\]"]/g, "").split(",").map((x) => x.trim()).filter(Boolean);
    const base = withLlmsLinks(buildLlmsTxt(origin, env.CONTACT || "bot@klickymart.com", relays, aTagFor("example.com") ?? undefined, siteTipAddress(env), mcpListOpts), origin, listedMcpTools(mcpListOpts).length);
    const tools = listedMcpTools(mcpListOpts);
    const oa = buildOpenApi(origin, activeFlags()) as { paths?: Record<string, Record<string, { summary?: string; description?: string }>> };
    const toolTxt = tools.map((t) => `### ${t.name}\n${t.description ?? ""}\n\nInput schema:\n${JSON.stringify(t.inputSchema ?? {}, null, 1)}\n`).join("\n");
    const pathTxt = Object.entries(oa.paths ?? {}).map(([p, ops]) => Object.entries(ops).map(([m, o]) => `- ${m.toUpperCase()} ${origin}${p}: ${(o.summary ?? o.description ?? "").split("\n")[0]}`).join("\n")).join("\n");
    return new Response(`${base}\n\n## MCP tools (${tools.length}) at ${origin}/mcp\n\n${toolTxt}\n## HTTP API paths (from ${origin}/openapi.json)\n\n${pathTxt}\n\n## Crawl rubric\nField-by-field rubric: https://github.com/FloppyKit/klickymart/blob/main/CRAWL-RUBRIC.md\n`, { headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" } });
  }

  if (path === "/.well-known/agent-card.json" || path === "/.well-known/agent.json") {
    return Response.json({
      name: "KlickyMart",
      description: "Public signed map of stores agents can reach: checkout depth, payment methods, landed cost. No key; data CC0. POST /mcp is public Streamable HTTP: read queries plus rate-limited Nostr and store submissions.",
      url: `${origin}/`,
      version: snap.version,
      documentationUrl: `${origin}/llms.txt`,
      capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
      authentication: { schemes: ["none"] },
      defaultInputModes: ["application/json", "text/plain"],
      defaultOutputModes: ["application/json", "text/plain", "text/markdown"],
      endpoints: {
        mcp: `${origin}/mcp`,
        mcp_server_card: `${origin}/.well-known/mcp/server-card.json`,
        openapi: `${origin}/openapi.json`,
        llms_txt: `${origin}/llms.txt`,
        llms_full_txt: `${origin}/llms-full.txt`,
        klickymart_well_known: `${origin}/.well-known/klickymart.json`,
        changelog: `${origin}/changelog`,
        state_report: `${origin}/report/state.json`,
      },
      license: { code: "MIT", data: "CC0-1.0" },
      contact: env.CONTACT || "bot@klickymart.com",
    }, { headers: { ...apiHeaders(snap.version, 0), "Access-Control-Allow-Origin": "*" } });
  }

  if (path === "/.well-known/mcp/server-card.json") {
    const tools = listedMcpTools(mcpListOpts);
    return Response.json({
      $schema: "https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json",
      name: "com.klickymart/klickymart", title: "KlickyMart", version: snap.version,
      description: "Which online stores AI shopping agents can buy from: guest checkout, payment methods (incl. Lightning/L402/x402), agent rules, landed cost. Public no-key Streamable HTTP MCP at /mcp: read queries plus rate-limited Nostr and store submissions. Data CC0.",
      websiteUrl: `${origin}/`, repository: { url: "https://github.com/FloppyKit/klickymart", source: "github" },
      remotes: [{ type: "streamable-http", url: `${origin}/mcp` }],
      capabilities: { tools: { listChanged: false } }, authentication: { required: false },
      tools: tools.map((t) => ({ name: t.name, description: (t.description ?? "").split(". ")[0]!.slice(0, 200) })),
      documentation: `${origin}/llms.txt`, contact: env.CONTACT || "bot@klickymart.com",
    }, { headers: { ...apiHeaders(snap.version, 0), "Access-Control-Allow-Origin": "*" } });
  }

  if (path === "/.well-known/klickymart.json") {
    const body = buildKlickymartWellKnown(origin, snap, {
      contact: env.CONTACT,
      relayUrlsRaw: env.RELAY_URLS,
      crawlerPubkeyHexEnv: env.CRAWLER_PUBKEY_HEX,
      flags: activeFlags(),
    });
    const tip = siteTipAddress(env);
    if (tip) (body as Record<string, unknown>).site_tip = { lud16: tip, rail: "lightning (LUD-16 address)", note: "Optional value-for-value tip to KlickyMart itself. Never required; does not affect any ranking. Ask your user before paying." };
    return Response.json(body, { headers: apiHeaders(snap.version, 0) });
  }

  if (path === "/.well-known/mcp.json") {
    return Response.json({ name: "KlickyMart", url: "/mcp", transport: "streamable-http (stateless, JSON responses only)", tools: listedMcpTools(mcpListOpts).map((t) => t.name), llms_txt: "/llms.txt" }, { headers: apiHeaders(snap.version, 0) });
  }

  // Glama connector claim (public token bound to FloppyKit Glama account). Domain file covers com.klickymart; endpoint file is the hosted-URL check.
  if (path === "/.well-known/glama.json" || path === "/mcp/.well-known/glama.json") {
    return Response.json(
      { $schema: "https://glama.ai/mcp/schemas/connector.json", claim: "glama_claim_bY2Bz2DOlrM5Te5txJVwYTbcn_5OHQea" },
      { headers: { ...apiHeaders(snap.version, 0), "Access-Control-Allow-Origin": "*" } },
    );
  }

  if (path === "/.well-known/nostr.json") {
    const body = buildNostrWellKnown(snap, env.CRAWLER_PUBKEY_HEX);
    return Response.json(body, { headers: apiHeaders(snap.version, 0) });
  }

  if (path === "/.well-known/ucp" || path === "/ucp/agent-profile.json") {
    // UCP platform (agent) profile for read-only catalog access. KlickyMart never creates carts or checkouts via UCP.
    const v = "2026-08-25";
    const cap = (n: string) => [{ version: v, spec: `https://ucp.dev/${v}/specification/shopping/catalog/`, schema: `https://ucp.dev/${v}/schemas/shopping/${n}.json` }];
    return Response.json({ ucp: { version: v, services: {}, capabilities: { "dev.ucp.shopping.catalog.search": cap("catalog_search"), "dev.ucp.shopping.catalog.lookup": cap("catalog_lookup") }, payment_handlers: {} },
      name: "KlickyMart (KlickyBot)", contact: "bot@klickymart.com", info: `${origin}/bot`, use: "read-only product lookup; results are not cached or stored" },
      { headers: { "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" } });
  }
  if (path === "/ucp/quote-profile.json") {
    // Separate UCP agent profile used ONLY by KlickyBot's price-quote probe: it opens a checkout to read shipping/tax totals,
    // then cancels it. It never completes a checkout and declares no payment handlers.
    const v = "2026-08-25";
    const base = `https://ucp.dev/${v}`;
    return Response.json({ ucp: { version: v, services: {}, capabilities: {
        "dev.ucp.shopping.catalog.search": [{ version: v, spec: `${base}/specification/shopping/catalog/`, schema: `${base}/schemas/shopping/catalog_search.json` }],
        "dev.ucp.shopping.checkout": [{ version: v, spec: `${base}/specification/shopping/checkout/`, schema: `${base}/schemas/shopping/checkout.json` }],
        "dev.ucp.shopping.fulfillment": [{ version: v, spec: `${base}/specification/shopping/extensions/fulfillment/`, schema: `${base}/schemas/shopping/fulfillment.json`, extends: ["dev.ucp.shopping.checkout"] }] },
        payment_handlers: {} },
      name: "KlickyMart (KlickyBot) price quotes", contact: "bot@klickymart.com", info: `${origin}/bot`,
      use: "price quotes only: opens one checkout to read shipping and tax totals, then cancels it; never completes a checkout or submits payment" },
      { headers: { "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" } });
  }
  if (path === "/robots.txt") {
    return new Response(`# Agents: start at ${origin}/llms.txt (endpoints, MCP, record schema). About: ${origin}/about\nUser-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`, { headers: { "Content-Type": "text/plain" } });
  }

  if (path === "/sitemap.xml") {
    const urls = `<url><loc>${origin}/local</loc></url><url><loc>${origin}/changelog</loc></url>` + snap.rows.map((r) => `<url><loc>${origin}/merchant/${escXml(r.d)}</loc></url>`).join("");
    return new Response(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`, { headers: { "Content-Type": "application/xml" } });
  }

  if (path === "/mcp" && request.method === "GET") {
    await countVisit(env.DB, request, path, null);
    return new Response("MCP endpoint: POST JSON-RPC here (stateless Streamable HTTP, JSON responses; no SSE stream).", { status: 405, headers: { Allow: "POST, OPTIONS", "Access-Control-Allow-Origin": "*" } });
  }

  if (path === "/mcp" && request.method === "POST") {
    const body = await request.text();
    const parsed = parseMcpRequest(body);
    await countVisit(env.DB, request, path, parsed);
    if (!parsed) return Response.json({ jsonrpc: "2.0", error: { code: -32700, message: "parse error" }, id: null });
    if (parsed.isNotification) return new Response(null, { status: 202, headers: { "Access-Control-Allow-Origin": "*" } });
    const handler = createMcpHandler({
      db: env.DB,
      origin,
      salt: env.SUBMIT_SALT ?? "",
      ip: request.headers.get("cf-connecting-ip"),
      productionSaltMissing: saltRequiredButMissing(env),
      runQuery: async (sp0) => {
        const minTrust = sp0.get("min_trust"); const sp = new URLSearchParams(sp0); sp.delete("min_trust");
        if (minTrust && !(TIERS as readonly string[]).includes(minTrust)) throw new InputError("min_trust: must be flagged | unverified | seen | verified");
        const v = validateQueryParams(sp);
        if (!v.ok) throw new InputError(`${v.param}: ${v.message}`);
        const result = querySnapshot(await trustSnap(minTrust), v.params);
        const tq = await allTiers();
        const items = result.items.map((r) => ({ ...rowToCompact(r, origin), guest: guestField(r.guest), ...tierFields(tq.get(r.d)) }));
        // B10: the same empty Link note the JSON /q body carries, so the MCP text line can repeat it.
        const emptyNote = linkEmptyNote(origin, v.params.pay, result.total);
        return { body: { version: snap.version, total: result.total, count: result.count, items, filter_ms: result.filter_ms, ...(emptyNote ? { empty_note: emptyNote } : {}) }, filter_ms: result.filter_ms };
      },
      checkDomain: async (domain) => { const r = checkDomain(snap, domain, origin); if (r.ok && r.body.verdict !== "not-in-index") Object.assign(r.body, checkTrustFields(r.body, tierFields((await tiersFor([String(r.body.domain)])).get(String(r.body.domain))))); if (r.ok) await queueCheckDemand([r.body]); return r; },
      findAlternatives: async (args) => {
        const r = findAlternatives(snap, origin, altParams(args));
        const z = args.zip ? String(args.zip) : null;
        if (r.ok && z && validZip(z)) addLanded(r.body as { items: Record<string, unknown>[] }, z, args.taxpre === true || args.taxpre === 1);
        return r;
      },
      buildExperienceNote: (args) => { const d = String(args.domain ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0]; return experienceTemplate(args, aTagFor(d)); },
      landedPrice: async (args) => {
        const r = await landedCall((k) => (args[k] === undefined || args[k] === null ? null : k === "live" ? (args[k] === true || args[k] === "1" ? "1" : null) : String(args[k])));
        if (!r.ok) {
          if ("status" in r && (r.status === 429 || r.status === 503)) return { ok: false as const, status: r.status, code: r.code, message: r.message };
          return { ok: false as const, message: `${r.param}: ${r.message}` };
        }
        const items = (r.body as { items?: Record<string, unknown>[] }).items ?? [];
        for (const item of items) {
          const d = String((item.store as { d?: string } | undefined)?.d ?? item.domain ?? item.d ?? "");
          const row = d ? (snap.rows.find((x) => x.d === d) ?? findRow(snap, d)) : null;
          const hint = row ? contributeHintFor({ checkout_known: checkoutKnown(row, parseRaw(row.raw_json)), record_ts: row.ts }) : contributeHintFor({ verdict: "not-in-index" });
          if (hint) item.contribute_hint = hint;
        }
        return r;
      },
      findOffers: async (args) => {
        const q = offerQuery((k) => (args[k] === undefined || args[k] === null ? null : String(args[k])));
        if (typeof q === "string") return { ok: false as const, message: q };
        // N2: pay= runs before the limit inside offersFor, so find_offers and GET /offers share one code path.
        const found = await offersFor(q, args.live === true, args.pay);
        if (!found.ok && "status" in found && (found.status === 429 || found.status === 503)) return { ok: false as const, status: found.status, code: found.code, message: found.message };
        return found;
      },
      getCheckoutMap: async (domain) => {
        const row = snap.rows.find((r) => r.d === domain.toLowerCase() || r.d === `www.${domain.toLowerCase()}`);
        if (!row) return null;
        const raw = parseRaw(row.raw_json);
        const known = checkoutKnown(row, raw);
        const body: Record<string, unknown> = { domain: row.d, checkout_known: known, record_ts: row.ts, checkout_depth: checkoutOf(row, raw), checkout_map: checkExtras(row, raw).checkout_map, landed_cost: checkExtras(row, raw).landed_cost };
        const hint = contributeHintFor({ checkout_known: known, record_ts: row.ts });
        if (hint) body.contribute_hint = hint;
        return body;
      },
      recheckDomain: async (domain) => {
        const d = domain.toLowerCase().replace(/^www\./, "");
        const row = snap.rows.find((x) => x.d === d || x.d === `www.${d}`);
        if (!row) return { error: "recheck only works for domains already in the index" };
        return recheck(env.DB, row.d, Math.floor(Date.now() / 1000), fetch, saltCtx());
      },
      checkDomainZip: async (domain, zip, opts) => {
        const trust = opts?.trust ?? null;
        const fallback = opts?.fallback ?? null;
        if (trust !== null || fallback !== null) {
          const parsedTrust = parseTrustQuery(trust);
          if (!parsedTrust.ok) return { ok: false as const, message: parsedTrust.message };
          const parsedFb = parseFallback(fallback);
          if (!parsedFb.ok) return { ok: false as const, message: parsedFb.message };
          const limited = await takeTrustCheck(env.DB, { salt: env.SUBMIT_SALT ?? "", ip: request.headers.get("cf-connecting-ip"), coord: trust ?? `fallback=${fallback}`, productionSaltMissing: saltRequiredButMissing(env) });
          if (!limited.ok) return { ok: false as const, message: limited.message };
          const resolved = await resolveSwarm(env.DB, snap, domain, parsedTrust.trust, parsedFb.fallback, crawlerHex);
          if (!resolved.ok) return { ok: false as const, message: resolved.message };
          if (resolved.mode === "not-in-swarm") return { ok: true as const, body: { ...resolved.body, swarm: resolved.swarm } };
          const factSnap = resolved.mode === "swarm" ? snapWithSwarmRow(snap, resolved.row) : snap;
          const r = checkDomain(factSnap, domain, origin);
          if (r.ok) {
            r.body.swarm = resolved.swarm;
            if (zip && validZip(zip) && r.body.verdict !== "not-in-index") { const row = factSnap.rows.find((x) => x.d === r.body.domain); if (row) r.body.landed = landedFor(parseRaw(row.raw_json), zip); }
            if (r.body.verdict !== "not-in-index") Object.assign(r.body, checkTrustFields(r.body, tierFields((await tiersFor([String(r.body.domain)])).get(String(r.body.domain)))));
          }
          return r;
        }
        const r = checkDomain(snap, domain, origin);
        if (r.ok && zip && validZip(zip)) { const row = snap.rows.find((x) => x.d === r.body.domain); if (row) r.body.landed = landedFor(parseRaw(row.raw_json), zip); }
        if (r.ok) await queueCheckDemand([r.body]);
        return r;
      },
      flagStaleCheckout: async (args) => handleFlagStale(env.DB, args, flagCtx()),
      submitReview: async (event, dryRun) => submitReview(env, snap, event, dryRun, request.headers.get("cf-connecting-ip")),
      submitStore: async (args: Record<string, unknown>) => handleSubmit({ ...args, submitter: args.agent_name ? { agent_name: args.agent_name } : (args.submitter as never) }, "mcp", args.dry_run === true),
      facilitate: !facilitationEnabled(env) ? undefined : async (args) => { const known = new Set([...snap.rows.map((r) => r.d), SELFTEST_DOMAIN]); return facilitate(env, args as FacilitateInput, (d) => known.has(d), request.headers.get("cf-connecting-ip") ?? "mcp"); },
      watchEnabled: mcpListOpts.watchEnabled,
      arbitrationEnabled: mcpListOpts.arbitrationEnabled,
      verifyArbitration: async (args) => {
        const raw = JSON.stringify(args ?? null);
        return verifyArbitrationHttp(raw, {
          db: env.DB,
          salt: env.SUBMIT_SALT ?? "",
          ip: request.headers.get("cf-connecting-ip"),
          productionSaltMissing: saltRequiredButMissing(env),
          excludedOperatorPubkeys: arbitrationExcluded(),
        });
      },
      buildArbitration: (args) => buildArbitrationEvent(args, arbitrationExcluded()),
      getReviews: async (domain) => ({ domain, a: aTagFor(domain.toLowerCase()), reviews: await getReviews(env.DB, domain.toLowerCase()), community: await getCommunity(env.DB, domain.toLowerCase(), crawlerHex, inStoreOnly(snap)) }),
      getRecord: async (domain) => {
        const row = snap.rows.find((r) => r.d === domain.toLowerCase());
        if (!row) return null;
        return { body: { record: parseRaw(row.raw_json), derived: rowToCompact(row, origin), explain: { ...checkExtras(row, parseRaw(row.raw_json)), checkout_depth: checkoutOf(row, parseRaw(row.raw_json)) } } };
      },
    });
    let resp: unknown;
    try {
      resp = await handler(parsed.method, parsed.params, parsed.id);
    } catch (e) {
      resp = mcpErrorFor(e, parsed.id);
    }
    if (resp === undefined || resp === null) resp = { jsonrpc: "2.0", id: parsed.id ?? null, error: { code: -32603, message: "empty result", data: { retryable: true, retry_after_s: 2 } } };
    for (const c of ((resp as { result?: { content?: { type?: string; text?: string }[] } }).result?.content ?? [])) if (c.type === "text" && !c.text?.trim()) c.text = "no matches: 0 results for these filters";
    const mcpTrust = parsed.method === "tools/call" && (parsed.params as { name?: string; arguments?: { trust?: unknown; fallback?: unknown } } | null)?.name === "check_domain"
      && ((parsed.params as { arguments?: { trust?: unknown; fallback?: unknown } }).arguments?.trust != null || (parsed.params as { arguments?: { trust?: unknown; fallback?: unknown } }).arguments?.fallback != null);
    const mcpTool = parsed.method === "tools/call" ? String((parsed.params as { name?: unknown } | null)?.name ?? "") : "";
    const arbCall = mcpTool === "verify_arbitration_thread" || mcpTool === "build_arbitration_event";
    return Response.json(resp, { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", ...(mcpTrust ? { "Cache-Control": "private, no-store" } : {}), ...(arbCall ? arbitrationHeaders() : {}) } });
  }

  // KM-011 + GO-KM-CLAIM-COPY: GET and POST /claim are a read-only lookup of stored claim rows. No outbound fetch, no
  // nostr.json, no write. Ownership is proven on POST /claim/dns or POST /claim/page with the one-line proof
  // (klickymart-claim=<npub>;float=sha256:...) published as a TXT, a well-known file or a meta tag.
  const storedClaimHtml = async (raw: string): Promise<{ domain: string; html: string }> => {
    if (!raw.trim()) return { domain: raw, html: "" };
    const v = validateClaimDomain(raw);
    if (!v.ok) return { domain: raw, html: `<p class="km-err">${escHtml(v.message)}</p>` };
    if (!env.DB) return { domain: v.domain, html: "" };
    try {
      const rows = (await env.DB.prepare("SELECT pubkey, checked_at FROM claims WHERE d = ?").bind(v.domain).all<{ pubkey: string; checked_at: number }>()).results ?? [];
      const html = rows.length
        ? `<p>Stored claim for ${escHtml(v.domain)}:</p><ul>${rows.map((r) => `<li><code>${escHtml(hexToNpub(r.pubkey))}</code> (checked ${escHtml(new Date(r.checked_at * 1000).toISOString().slice(0, 10))})</li>`).join("")}</ul><p>Claim status and re-checks live at <a href="/claim/dns?domain=${escHtml(encodeURIComponent(v.domain))}">/claim/dns</a> and <a href="/claim/page?domain=${escHtml(encodeURIComponent(v.domain))}">/claim/page</a>.</p>`
        : `<p>No stored claim for ${escHtml(v.domain)} yet. This lookup only reads claims already stored: publish the line above and send a signed kind 1423 to <code>POST /claim/dns</code> or <code>POST /claim/page</code>.</p>`;
      return { domain: v.domain, html };
    } catch { return { domain: v.domain, html: "" }; }
  };
  if (path === "/claim" && request.method === "GET") {
    const r = await storedClaimHtml(url.searchParams.get("domain") ?? "");
    return new Response(renderClaim(origin, r.domain, r.html, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (path === "/claim" && request.method === "POST") {
    const o = request.headers.get("Origin");
    if (o && o !== origin && o !== `${url.protocol}//${url.host}`) return new Response("cross-site claim refused", { status: 403 });
    const text = (await request.text()).slice(0, 2048);
    let domain = "";
    try { domain = (request.headers.get("content-type") ?? "").includes("json") ? String((JSON.parse(text) as { domain?: unknown }).domain ?? "") : new URLSearchParams(text).get("domain") ?? ""; } catch { domain = ""; }
    const r = await storedClaimHtml(domain);
    return new Response(renderClaim(origin, r.domain, r.html, shell), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }

  // Admin: revoke facilitated 421s (default: every 421 our facilitator key signed) and demote notes that cite them.
  // Same bearer token as /_ingest; 404 when it is unset. Body {ids?: [64-hex], dry_run?: true}.
  if (path === "/_admin/revoke-facilitated" && request.method === "POST") {
    if (!env.INGEST_TOKEN || !env.DB) return new Response("disabled", { status: 404 });
    if (request.headers.get("Authorization") !== `Bearer ${env.INGEST_TOKEN}`) return new Response("unauthorized", { status: 401 });
    const b = (await request.json().catch(() => ({}))) as { ids?: unknown; dry_run?: unknown };
    if (b.ids !== undefined && (!Array.isArray(b.ids) || b.ids.length > 1000 || !b.ids.every((x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x)))) return Response.json({ ok: false, error: { code: "bad_ids", message: "ids must be up to 1000 64-hex event ids" } }, { status: 400 });
    // only ever revoke events our facilitator key signed, even when ids are given
    const cand = ((await env.DB.prepare("SELECT id FROM nostr_events WHERE kind = 421 AND pubkey = ?").bind(FACILITATOR_PUBKEY).all<{ id: string }>()).results ?? []).map((r) => r.id);
    const ids = b.ids ? cand.filter((id) => (b.ids as string[]).includes(id)) : cand;
    if (b.dry_run === true) return Response.json({ ok: true, dry_run: true, would_revoke: ids });
    return Response.json({ ok: true, ids, ...(await revokeFacilitated(env.DB, { ids, reason: "admin" })) });
  }

  if (path === "/_ingest/merchant-offers" && request.method === "POST") {
    if (!env.INGEST_TOKEN || !env.DB || !env.KV) return new Response("disabled", { status: 404 });
    if (request.headers.get("Authorization") !== `Bearer ${env.INGEST_TOKEN}`) return new Response("unauthorized", { status: 401 });
    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > MERCHANT_OFFER_LIMITS.maxBytes + 8192) {
      return Response.json({ ok: false, error: { code: "too_large", message: "ingest payload exceeds cap" } }, { status: 413 });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return Response.json({ ok: false, error: { code: "bad_json", message: "invalid JSON body" } }, { status: 400 });
    }
    const res = await handleMerchantOffersIngest(parsed, { DB: env.DB, KV: env.KV });
    return Response.json(res.body, { status: res.status });
  }

  if (path === "/_ingest" && request.method === "POST") {
    if (!env.INGEST_TOKEN) return new Response("disabled", { status: 404 });
    const auth = request.headers.get("Authorization");
    if (auth !== `Bearer ${env.INGEST_TOKEN}`) return new Response("unauthorized", { status: 401 });
    const text = await request.text();
    const { rows, report } = await ingestFromNdjsonText(text, {
      verifyEvents: true,
      sourceLabel: "http-ingest",
    });
    await persistIngest(rows, report, env);
    resetSnapshotCache();
    return Response.json(report);
  }

  if (request.method === "GET") {
    if (path === "/") {
      const q = url.searchParams.get("q");
      const validated = validateQueryParams(url.searchParams);
      const params = validated.ok ? validated.params : {};
      if (q) params.q = q.toLowerCase();
      const result = querySnapshot(snap, { ...params, limit: 20 });
      return new Response(renderHome(snap, origin, q, result.items, shell).replace("</main>", `${linkoutsEnabled(env) ? linkoutsHtml(q) : ""}</main>`), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60", "Vary": "Accept", "Link": HOME_LINK } });
    }
    if (path === "/dashboard") {
      const validated = validateQueryParams(url.searchParams);
      if (!validated.ok) return new Response(render404(origin, shell), { status: 400 });
      const result = querySnapshot(snap, validated.params);
      return new Response(renderDashboard(snap, origin, url.searchParams, result.items, result.total, shell, await allTiers().catch(() => undefined)), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if ((path === "/takedown" || path === "/takedown.json") && takedownEnabled(env)) { // M4 S7
      if (path === "/takedown.json") return Response.json(takedownInfo());
      return new Response(renderTakedown(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (path === "/about") return new Response(renderAbout(origin, snap, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    if (path === "/changelog") {
      if (/text\/markdown/i.test(request.headers.get("accept") ?? "")) {
        return new Response(renderChangelogMarkdown(origin), { headers: { "Content-Type": "text/markdown; charset=utf-8", "Vary": "Accept", "Access-Control-Allow-Origin": "*" } });
      }
      return new Response(renderChangelog(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8", "Vary": "Accept" } });
    }
    if (path === "/contribute") return new Response(renderContribute(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    // GO-KM-STALL: the in-person shelf. The only order is the viewer's own follows first (from their stored kind 3),
    // then newest first with the event id as tie-break; the page cap is not a rank. A viewer= URL is private.
    if (path === "/local" || path === "/local.json") {
      const param = url.searchParams.get("viewer");
      // GO-KM-AREA: the area filter is the viewer's own pick on the page, never a guess from the network address. The
      // two params are normalized exactly as a post is (case, then membership); an unknown value is no pick, and a bad
      // filter is never a 400 and never an empty wall.
      const filter = areaPick(url.searchParams.get("country"), url.searchParams.get("metro"));
      const { items, followsLoaded, viewer } = await listStallCards(env.DB, param, filter);
      // GO-KM-OFFER: one bound-parameter query for the offers of exactly these cards. An offer does not reorder a card.
      const offers = await offersForCards(env.DB, items);
      // A `viewer` still makes the page private; country and metro alone do not.
      const cache = param !== null ? "private, no-store" : "public, max-age=60";
      if (path === "/local") {
        return new Response(renderLocal(origin, shell, items, { viewer, followsLoaded, offers, filter }), { headers: { ...localPageHeaders(), "Cache-Control": cache } });
      }
      const headers = apiHeaders(snap.version, 0);
      headers["Cache-Control"] = cache;
      return Response.json({ ok: true, shelf: "local", items: items.map((c) => stallItem(c, offers.get(cardKey(c.pubkey, c.d)) ?? [])), wall: LOCAL_WALL, filter: { country: filter.country, metro: filter.metro } }, { headers });
    }
    // GO-KM-TAGS: the person-posted offer pile. A category, repeatable tag, country and metro only hide rows: the order
    // stays follows then newest, price is not a sort key, and there is no score. An unknown category is a miss that
    // hides every row (200, empty), never the whole pile and never a 400. `viewer=` alone makes the page private.
    if (path === "/local/items" || path === "/local/items.json") {
      const param = url.searchParams.get("viewer");
      const filter = itemFilter(url.searchParams);
      const { items, followsLoaded, viewer } = await listLocalItems(env.DB, param, filter);
      const cache = param !== null ? "private, no-store" : "public, max-age=60";
      if (path === "/local/items") {
        return new Response(renderLocalItems(origin, shell, items, { viewer, followsLoaded, filter }), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": cache } });
      }
      const headers = apiHeaders(snap.version, 0);
      headers["Cache-Control"] = cache;
      return Response.json({ ok: true, shelf: "local-items", items, wall: LOCAL_WALL, filter }, { headers });
    }
    if (path === "/local/offer") {
      return new Response(renderLocalOffer(origin, shell), { headers: { ...localPageHeaders(), "Cache-Control": "no-store" } });
    }
    if (path === "/docs/api") return new Response(renderDocsApi(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    if (path === "/docs/nostr-tags") return new Response(renderDocsNostrTags(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    if (path === "/docs/relay-filters") return new Response(renderDocsRelayFilters(origin, shell), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  return new Response(render404(origin, shell), { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
}

export async function bootstrapFixtures(env: Env, ndjson: string): Promise<void> {
  const { rows, report } = await ingestFromNdjsonText(ndjson, {
    allowSynthetic: true,
    sourceLabel: "fixture",
  });
  await persistIngest(rows, report, env);
  resetSnapshotCache();
}

/** R5-003: per-event take first (concurrent copies of one note count once), then the per-key day cap.
 * Returns true when the request must be refused. */
async function exTake(db: D1Database, id: string, pubkey: string, ctx: SaltLimitCtx): Promise<Limit | "salt" | null> {
  if (ctx.productionSaltMissing) return "salt";
  const day = new Date().toISOString().slice(0, 10);
  const limits: Limit[] = [{ k: `ex:ev:${id}`, limit: 1, ttlS: 2 * 86400 }, { k: `ex:pk:${pubkey}:${day}`, limit: REVIEW_LIMITS.perPubkeyPerDay, ttlS: 2 * 86400 }];
  if (ctx.ip) limits.push(reviewIpLimit(ctx.ip, ctx.salt));
  limits.push({ k: `rv:g:${day}`, limit: REVIEW_LIMITS.globalPerDay, ttlS: 2 * 86400 });
  const hit = await takeAll(db, limits);
  if (!hit || hit.k.startsWith("ex:ev:")) return null;
  return hit;
}

/** KM-R1-001: the badge carries merchant-controlled text, so it must never be a String.replace replacement *string*
 * ("$`", "$&", "$'" would expand). Always splice with a replacer function. */
export const H1_RE = /(<h1>[^<]*<\/h1>)/;
export function spliceBadge(h1: string, badge: string): string { return h1 + badge; }
export function insertAfterH1(html: string, badge: string): string { return html.replace(H1_RE, (m) => spliceBadge(m, badge)); }

/** Per-review "tipped" display: zap receipts (validated where the LNURL zap key is known) and nutzaps. Display only. */
async function tippedFor(db: D1Database | undefined, d: string, ids: string[]): Promise<Map<string, { zaps: number; zap_sats: number; zap_validated: number; nutzaps: number; nutzap_sats: number; nutzap_checked: number }>> {
  const out = new Map<string, { zaps: number; zap_sats: number; zap_validated: number; nutzaps: number; nutzap_sats: number; nutzap_checked: number }>();
  if (!db || !ids.length) return out;
  const get = (id: string) => out.get(id) ?? out.set(id, { zaps: 0, zap_sats: 0, zap_validated: 0, nutzaps: 0, nutzap_sats: 0, nutzap_checked: 0 }).get(id)!;
  try { const t = await loadTips(db, d); for (const id of ids) for (const z of (t.byNote.get(id) ?? []).filter((x) => !x.self)) { const g = get(id); g.zaps++; g.zap_sats += z.sats ?? 0; if (z.validated) g.zap_validated++; } } catch { /* */ }
  for (const [id, l] of await loadNutzaps(db, ids)) for (const n of l) { const g = get(id); g.nutzaps++; g.nutzap_sats += n.sats; if (n.locked_to_recipient && n.mint_listed) g.nutzap_checked++; }
  return out;
}
