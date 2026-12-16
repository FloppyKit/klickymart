/** Relay reads and writes against the active profile only. */

import type { NostrEvent, ParsedNip99Listing } from "@klickymart/protocol";
import { relaysForTransport, type RelayProfile } from "./profiles.js";
import { EOSE_TIMEOUT_MS, publishToRelays, queryWithTimeout, withRelayPool, type PoolLike, type PublishResult } from "./pool.js";
import { followSetFromEvents, followsFromEvents, ingestEvents, type Ingested } from "./verify-ingest.js";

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
  for (const store of stores) {
    const coord = `31420:${store.pubkey.toLowerCase()}:${store.domain.toLowerCase()}`;
    if (!coords.includes(coord)) coords.push(coord);
  }
  if (coords.length === 0) return [];
  const filters: Record<string, unknown>[] = [];
  for (let i = 0; i < coords.length; i += 50) {
    filters.push({ kinds: [422], "#a": coords.slice(i, i + 50), limit: 200 });
  }
  return filters;
}

export async function loadStores(profile: RelayProfile, authors: string[], factory?: () => PoolLike, timeoutMs = EOSE_TIMEOUT_MS): Promise<Ingested> {
  const { buildCrawlRecordFilter } = await import("./verify-ingest.js");
  const authorChunks: string[][] = [];
  const list = authors.slice(0, 200);
  if (list.length) authorChunks.push(list);
  const filters = authorChunks.length
    ? authorChunks.map((chunk) => buildCrawlRecordFilter({ authors: chunk, includeLegacyNamespace: true, limit: 200 }))
    : [buildCrawlRecordFilter({ includeLegacyNamespace: true, limit: 50 })];
  const records = await fetchFilters(profile, filters as unknown as Record<string, unknown>[], factory, timeoutMs);
  const parsed = ingestEvents(records);
  const reviewFilters = filtersForStoreReviews(parsed.stores);
  if (reviewFilters.length === 0) return parsed;
  const reviews = await fetchFilters(profile, reviewFilters, factory, timeoutMs);
  return ingestEvents([...records, ...reviews]);
}
