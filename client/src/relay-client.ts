/** Relay reads and writes against the active profile only. */

import type { NostrEvent, ParsedNip99Listing } from "@klickymart/protocol";
import { relaysForTransport, type RelayProfile } from "./profiles.js";
import { EOSE_TIMEOUT_MS, publishToRelays, queryWithTimeout, withRelayPool, type PoolLike, type PublishResult } from "./pool.js";
import { buildCrawlRecordFilter, followSetFromEvents, followsFromEvents, ingestEvents, newestByKey, type Ingested } from "./verify-ingest.js";
import type { ParsedCrawlRecord } from "@klickymart/protocol";

export const MAX_STORE_AUTHORS = 90;
export const MAX_STORE_EVENTS_PER_FILTER = 2000;
export const MAX_TOTAL_STORE_EVENTS = 5000;
export const MAX_STORE_FILTERS = 10;
export const MAX_REVIEW_FILTER_CHUNKS = 8;

const HEX64 = /^[0-9a-f]{64}$/;
const REVIEW_COORDS_PER_FILTER = 50;

/** Lowercase, validate, dedupe, and cap trusted crawler authors in priority order. */
export function normalizeStoreAuthors(authors: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of authors) {
    if (typeof raw !== "string") continue;
    const pk = raw.trim().toLowerCase();
    if (!HEX64.test(pk) || seen.has(pk)) continue;
    seen.add(pk);
    out.push(pk);
    if (out.length >= MAX_STORE_AUTHORS) break;
  }
  return out;
}

function balancedChunks<T>(list: readonly T[], parts: number): T[][] {
  const base = Math.floor(list.length / parts);
  const extra = list.length % parts;
  const chunks: T[][] = [];
  let offset = 0;
  for (let i = 0; i < parts; i++) {
    const size = base + (i < extra ? 1 : 0);
    chunks.push(list.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
}

/** Pure, synchronous 31420 filters. Every filter limit is <= 2000 and the list is <= 10 filters. */
export function buildStoreCrawlFilters(authors: readonly string[]): ReturnType<typeof buildCrawlRecordFilter>[] {
  const list = normalizeStoreAuthors(authors);
  if (list.length === 0) {
    return [buildCrawlRecordFilter({ includeLegacyNamespace: true, limit: 50 })];
  }
  if (list.length <= MAX_STORE_FILTERS) {
    const limit = Math.min(MAX_STORE_EVENTS_PER_FILTER, Math.floor(MAX_TOTAL_STORE_EVENTS / list.length));
    return list.map((pk) => buildCrawlRecordFilter({ authors: [pk], includeLegacyNamespace: true, limit }));
  }
  const chunks = balancedChunks(list, MAX_STORE_FILTERS);
  const limit = Math.min(MAX_STORE_EVENTS_PER_FILTER, Math.max(50, Math.floor(MAX_TOTAL_STORE_EVENTS / chunks.length)));
  return chunks.map((chunk) => buildCrawlRecordFilter({ authors: chunk, includeLegacyNamespace: true, limit }));
}

function byNewestFirst(a: { created_at: number; id: string }, b: { created_at: number; id: string }): number {
  if (a.created_at !== b.created_at) return b.created_at - a.created_at;
  const ai = a.id.toLowerCase();
  const bi = b.id.toLowerCase();
  if (ai < bi) return -1;
  if (ai > bi) return 1;
  return 0;
}

function seenAuthorOrder(stores: readonly { pubkey: string }[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const store of stores) {
    const pk = store.pubkey.toLowerCase();
    if (seen.has(pk)) continue;
    seen.add(pk);
    out.push(pk);
  }
  return out;
}

/** Fair cap so one prolific author cannot fill the catalog or the review budget. */
export function capStoresRoundRobin(stores: readonly ParsedCrawlRecord[], authorOrder: readonly string[]): ParsedCrawlRecord[] {
  const byAuthor = new Map<string, ParsedCrawlRecord[]>();
  for (const store of stores) {
    const pk = store.pubkey.toLowerCase();
    const bucket = byAuthor.get(pk);
    if (bucket) bucket.push(store);
    else byAuthor.set(pk, [store]);
  }
  for (const bucket of byAuthor.values()) bucket.sort(byNewestFirst);
  const order = authorOrder.length
    ? authorOrder
    : [...byAuthor.keys()];
  const queues = order.map((pk) => byAuthor.get(pk.toLowerCase()) ?? []).filter((q) => q.length > 0);
  const out: ParsedCrawlRecord[] = [];
  let progressed = true;
  while (out.length < MAX_TOTAL_STORE_EVENTS && progressed) {
    progressed = false;
    for (const queue of queues) {
      const next = queue.shift();
      if (!next) continue;
      out.push(next);
      progressed = true;
      if (out.length >= MAX_TOTAL_STORE_EVENTS) break;
    }
  }
  return out;
}

export async function publishEvent(
  profile: RelayProfile,
  event: NostrEvent,
  factory?: () => PoolLike,
): Promise<PublishResult[]> {
  const relays = relaysForTransport(profile);
  if (relays.length === 0) return [];
  return withRelayPool(relays, (pool) => publishToRelays(pool, relays, event), factory);
}

export async function fetchFilters(
  profile: RelayProfile,
  filters: Record<string, unknown>[],
  factory?: () => PoolLike,
  timeoutMs = EOSE_TIMEOUT_MS,
): Promise<unknown[]> {
  const relays = relaysForTransport(profile);
  if (relays.length === 0 || filters.length === 0) return [];
  return withRelayPool(relays, (pool) => queryWithTimeout(pool, relays, filters, timeoutMs), factory);
}

export async function loadFollows(profile: RelayProfile, pubkey: string, factory?: () => PoolLike, timeoutMs = EOSE_TIMEOUT_MS): Promise<Set<string>> {
  const events = await fetchFilters(profile, [{ kinds: [3], authors: [pubkey.toLowerCase()], limit: 20 }], factory, timeoutMs);
  return new Set(followsFromEvents(events, pubkey));
}

export async function loadFollowSet(
  profile: RelayProfile,
  ownerPubkey: string,
  dTag: string,
  factory?: () => PoolLike,
  timeoutMs = EOSE_TIMEOUT_MS,
): Promise<string[]> {
  const owner = ownerPubkey.trim().toLowerCase();
  const slug = dTag.trim();
  if (!/^[0-9a-f]{64}$/.test(owner) || !slug) return [];
  const events = await fetchFilters(profile, [{ kinds: [30000], authors: [owner], "#d": [slug], limit: 20 }], factory, timeoutMs);
  return followSetFromEvents(events, owner, slug);
}

export async function loadBoard(profile: RelayProfile, owner: string, slug: string, factory?: () => PoolLike, timeoutMs = EOSE_TIMEOUT_MS): Promise<Ingested> {
  const { buildStallBoardFilters, buildTaskResponsesFilter } = await import("./verify-ingest.js");
  const filters = buildStallBoardFilters({ ownerPubkey: owner, stallSlug: slug, limit: 200 });
  const first = await fetchFilters(profile, filters as unknown as Record<string, unknown>[], factory, timeoutMs);
  const ingested = ingestEvents(first);
  const needIds = ingested.needs.map((n) => n.id);
  if (needIds.length) {
    const more = await fetchFilters(profile, [buildTaskResponsesFilter(needIds, { limit: 400 }) as unknown as Record<string, unknown>], factory, timeoutMs);
    return ingestEvents([...first, ...more]);
  }
  return ingested;
}

export async function loadNip99Listings(
  profile: RelayProfile,
  factory?: () => PoolLike,
  timeoutMs = EOSE_TIMEOUT_MS,
): Promise<ParsedNip99Listing[]> {
  const { buildNip99ListingsFilter } = await import("./verify-ingest.js");
  const events = await fetchFilters(profile, [buildNip99ListingsFilter({ limit: 200 }) as unknown as Record<string, unknown>], factory, timeoutMs);
  return ingestEvents(events).nip99Listings;
}

export async function loadShelf(profile: RelayProfile, factory?: () => PoolLike, timeoutMs = EOSE_TIMEOUT_MS): Promise<Ingested> {
  const events = await fetchFilters(profile, [
    { kinds: [30420], limit: 200 },
    { kinds: [30421], limit: 400 },
  ], factory, timeoutMs);
  return ingestEvents(events);
}

/** Scope 422 store reviews to loaded 31420 coordinates. Empty when no stores were verified. */
export function filtersForStoreReviews(stores: readonly { pubkey: string; domain: string }[]): Record<string, unknown>[] {
  const coords: string[] = [];
  const seen = new Set<string>();
  for (const store of stores) {
    const coord = `31420:${store.pubkey.toLowerCase()}:${store.domain.toLowerCase()}`;
    if (seen.has(coord)) continue;
    seen.add(coord);
    coords.push(coord);
    if (coords.length >= MAX_REVIEW_FILTER_CHUNKS * REVIEW_COORDS_PER_FILTER) break;
  }
  if (coords.length === 0) return [];
  const filters: Record<string, unknown>[] = [];
  for (let i = 0; i < coords.length; i += REVIEW_COORDS_PER_FILTER) {
    filters.push({ kinds: [422], "#a": coords.slice(i, i + REVIEW_COORDS_PER_FILTER), limit: 200 });
    if (filters.length >= MAX_REVIEW_FILTER_CHUNKS) break;
  }
  return filters;
}

export async function loadStores(profile: RelayProfile, authors: string[], factory?: () => PoolLike, timeoutMs = EOSE_TIMEOUT_MS): Promise<Ingested> {
  const requested = normalizeStoreAuthors(authors);
  const filters = buildStoreCrawlFilters(requested);
  const records = await fetchFilters(profile, filters as unknown as Record<string, unknown>[], factory, timeoutMs);
  const parsed = ingestEvents(records);
  const allow = new Set(requested);
  const scoped = requested.length
    ? parsed.stores.filter((store) => allow.has(store.pubkey.toLowerCase()))
    : parsed.stores;
  const deduped = newestByKey(scoped, (store) => `${store.pubkey.toLowerCase()}:${store.domain.toLowerCase()}`);
  const authorOrder = requested.length ? requested : seenAuthorOrder(deduped);
  const cappedStores = capStoresRoundRobin(deduped, authorOrder);
  const reviewFilters = filtersForStoreReviews(cappedStores);
  if (reviewFilters.length === 0) return { ...parsed, stores: cappedStores };
  const reviews = await fetchFilters(profile, reviewFilters, factory, timeoutMs);
  const parsedReviews = ingestEvents(reviews);
  return { ...parsed, stores: cappedStores, reviews: parsedReviews.reviews };
}
