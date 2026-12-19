/** O(1)-size Nostr REQ filter builders (zero unbounded #r/#a domain arrays; safe under strfry 128 KiB / 500-item caps). */
import {
  ALL_CRAWL_NAMESPACES,
  MERCHANT_OFFERS_D_PREFIX,
  NIP_CRAWL_NAMESPACE,
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_CRAWL_RECORD,
  NOSTR_KIND_DOMAIN_CLAIM,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_MERCHANT_OFFERS,
  NOSTR_KIND_NEED,
  NOSTR_KIND_NIP99_LISTING,
  NOSTR_KIND_OFFER,
  NOSTR_KIND_SCOUT_NEED,
  NOSTR_KIND_STALL,
  NOSTR_KIND_STORE_SUGGESTION,
} from "./kinds.js";

export interface NostrFilter {
  kinds?: number[];
  authors?: string[];
  since?: number;
  until?: number;
  limit?: number;
  [tagFilter: `#${string}`]: string[] | undefined;
}

/** Query crawl records (31420). Note: Nostr relays evaluate multiple values inside one "#l" array as OR,
 *  so pass at most one selective label in `label` and filter any additional labels client-side. */
export function buildCrawlRecordFilter(opts: {
  domain?: string;
  authors?: string[];
  label?: string;
  tags?: string[];
  includeLegacyNamespace?: boolean;
  since?: number;
  limit?: number;
} = {}): NostrFilter {
  const f: NostrFilter = {
    kinds: [NOSTR_KIND_CRAWL_RECORD],
    "#L": opts.includeLegacyNamespace === false ? [NIP_CRAWL_NAMESPACE] : [...ALL_CRAWL_NAMESPACES],
  };
  if (opts.domain) f["#d"] = [opts.domain.trim().toLowerCase()];
  if (opts.authors?.length) f.authors = opts.authors.slice(0, 200);
  if (opts.label) f["#l"] = [opts.label.trim().toLowerCase()];
  if (opts.tags?.length) f["#t"] = opts.tags.slice(0, 50);
  if (typeof opts.since === "number") f.since = opts.since;
  if (typeof opts.limit === "number") f.limit = opts.limit;
  return f;
}

/** Query a stall/chore board (30420) together with its person offers (30421), stall tasks (420),
 *  and 421/422 responses referencing the board owner (does not require optional #a on 421/422). */
export function buildStallBoardFilters(opts: {
  ownerPubkey: string;
  stallSlug: string;
  since?: number;
  limit?: number;
}): NostrFilter[] {
  const owner = opts.ownerPubkey.trim().toLowerCase();
  const slug = opts.stallSlug.trim().toLowerCase();
  const coord = `${NOSTR_KIND_STALL}:${owner}:${slug}`;
  const base: Partial<NostrFilter> = {};
  if (typeof opts.since === "number") base.since = opts.since;
  if (typeof opts.limit === "number") base.limit = opts.limit;
  return [
    { kinds: [NOSTR_KIND_STALL], authors: [owner], "#d": [slug], ...base },
    { kinds: [NOSTR_KIND_OFFER], authors: [owner], "#a": [coord], ...base },
    { kinds: [NOSTR_KIND_NEED], authors: [owner], "#a": [coord], ...base },
    { kinds: [NOSTR_KIND_FULFILLMENT], "#p": [owner], ...base },
    { kinds: [NOSTR_KIND_ACCEPTANCE], authors: [owner], ...base },
  ];
}

/** Query 421 fulfillments and 422 acceptances directly by 420 need event IDs (#e), without requiring #a tags. */
export function buildTaskResponsesFilter(
  needIds: readonly string[],
  opts: { since?: number; limit?: number } = {},
): NostrFilter {
  const f: NostrFilter = {
    kinds: [NOSTR_KIND_FULFILLMENT, NOSTR_KIND_ACCEPTANCE],
    "#e": needIds.slice(0, 400).map((x) => x.trim().toLowerCase()),
  };
  if (typeof opts.since === "number") f.since = opts.since;
  if (typeof opts.limit === "number") f.limit = opts.limit;
  return f;
}

/** Query domain-hosted merchant offers manifests (kind 30423) for one domain or trusted pubkeys. */
export function buildMerchantOffersFilter(opts: {
  domain?: string;
  authors?: string[];
  since?: number;
  limit?: number;
} = {}): NostrFilter {
  const f: NostrFilter = { kinds: [NOSTR_KIND_MERCHANT_OFFERS] };
  if (opts.domain) f["#d"] = [`${MERCHANT_OFFERS_D_PREFIX}${opts.domain.trim().toLowerCase()}`];
  if (opts.authors?.length) f.authors = opts.authors.slice(0, 200);
  if (typeof opts.since === "number") f.since = opts.since;
  if (typeof opts.limit === "number") f.limit = opts.limit;
  return f;
}

/** O(1) catch-up filters for core KlickyMart kinds (never expands domain catalogs into #r/#a arrays).
 *  Scout kinds 30425/1426 are intentionally absent so a freshness flood cannot advance stall catch-up. */
export function buildCoreCatchupFilters(since: number): NostrFilter[] {
  return [
    { kinds: [NOSTR_KIND_CRAWL_RECORD], since },
    { kinds: [NOSTR_KIND_NEED, NOSTR_KIND_FULFILLMENT, NOSTR_KIND_ACCEPTANCE], since },
    { kinds: [NOSTR_KIND_STORE_SUGGESTION, NOSTR_KIND_DOMAIN_CLAIM], since },
    { kinds: [NOSTR_KIND_STALL, NOSTR_KIND_OFFER, NOSTR_KIND_MERCHANT_OFFERS], since },
  ];
}

/** Scout-need subscription. Always scoped to #L=klickymart. Optional #d. Authors capped at 200.
 *  Not used by buildCoreCatchupFilters or Worker relay ingest. */
export function buildScoutNeedFilter(opts: {
  domain?: string;
  authors?: string[];
  since?: number;
  limit?: number;
} = {}): NostrFilter {
  const f: NostrFilter = {
    kinds: [NOSTR_KIND_SCOUT_NEED],
    "#L": [NIP_CRAWL_NAMESPACE],
  };
  if (opts.domain) f["#d"] = [opts.domain.trim().toLowerCase()];
  if (opts.authors?.length) f.authors = opts.authors.slice(0, 200);
  if (typeof opts.since === "number") f.since = opts.since;
  if (typeof opts.limit === "number") f.limit = opts.limit;
  return f;
}

/** Query optional NIP-99 (kind 30402) classified listings for interop display. */
export function buildNip99ListingsFilter(opts: {
  authors?: string[];
  tags?: string[];
  since?: number;
  limit?: number;
} = {}): NostrFilter {
  const f: NostrFilter = { kinds: [NOSTR_KIND_NIP99_LISTING] };
  if (opts.authors?.length) f.authors = opts.authors.slice(0, 200);
  if (opts.tags?.length) f["#t"] = opts.tags.slice(0, 20).map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (typeof opts.since === "number") f.since = opts.since;
  if (typeof opts.limit === "number") f.limit = opts.limit;
  return f;
}
