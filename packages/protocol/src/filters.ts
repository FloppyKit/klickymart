/** O(1)-size Nostr REQ filter builders (zero unbounded #r/#a domain arrays; safe under strfry 128 KiB / 500-item caps). */
import {
  ALL_CRAWL_NAMESPACES,
  NIP_CRAWL_NAMESPACE,
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_CRAWL_RECORD,
  NOSTR_KIND_DOMAIN_CLAIM,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_MERCHANT_OFFERS,
  NOSTR_KIND_NEED,
  NOSTR_KIND_OFFER,
  NOSTR_KIND_STALL,
  NOSTR_KIND_STORE_SUGGESTION,
} from "./kinds";

export interface NostrFilter {
  kinds?: number[];
  authors?: string[];
  since?: number;
  until?: number;
  limit?: number;
  [tagFilter: `#${string}`]: string[] | undefined;
}

/** Query crawl records (31420) by optional canonical labels (e.g. "status:crawled", "pay:lightning", "guest:yes"),
 *  trusted crawler pubkeys, domain, and namespace (defaults to canonical + legacy during migration). */
export function buildCrawlRecordFilter(opts: {
  domain?: string;
  authors?: string[];
  labels?: string[];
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
  if (opts.labels?.length) f["#l"] = opts.labels.slice(0, 50);
  if (opts.tags?.length) f["#t"] = opts.tags.slice(0, 50);
  if (typeof opts.since === "number") f.since = opts.since;
  if (typeof opts.limit === "number") f.limit = opts.limit;
  return f;
}

/** Query a stall/chore board (30420) together with its person offers (30421) and stall tasks (420) + responses (421/422). */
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
    { kinds: [NOSTR_KIND_FULFILLMENT, NOSTR_KIND_ACCEPTANCE], "#a": [coord], ...base },
  ];
}

/** Query domain-hosted merchant offers manifests (kind 30423) for one domain or trusted pubkeys. */
export function buildMerchantOffersFilter(opts: {
  domain?: string;
  authors?: string[];
  since?: number;
  limit?: number;
} = {}): NostrFilter {
  const f: NostrFilter = { kinds: [NOSTR_KIND_MERCHANT_OFFERS] };
  if (opts.domain) f["#d"] = [`offers:${opts.domain.trim().toLowerCase()}`];
  if (opts.authors?.length) f.authors = opts.authors.slice(0, 200);
  if (typeof opts.since === "number") f.since = opts.since;
  if (typeof opts.limit === "number") f.limit = opts.limit;
  return f;
}

/** O(1) catch-up filters for core KlickyMart kinds (never expands domain catalogs into #r/#a arrays). */
export function buildCoreCatchupFilters(since: number): NostrFilter[] {
  return [
    { kinds: [NOSTR_KIND_CRAWL_RECORD], since },
    { kinds: [NOSTR_KIND_NEED, NOSTR_KIND_FULFILLMENT, NOSTR_KIND_ACCEPTANCE], since },
    { kinds: [NOSTR_KIND_STORE_SUGGESTION, NOSTR_KIND_DOMAIN_CLAIM], since },
    { kinds: [NOSTR_KIND_STALL, NOSTR_KIND_OFFER, NOSTR_KIND_MERCHANT_OFFERS], since },
  ];
}
