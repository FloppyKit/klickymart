/** Relay reads and writes against the active profile only. */

import type { NostrEvent } from "@klickymart/protocol";
import { relaysForTransport, type RelayProfile } from "./profiles.js";
import { publishToRelays, queryWithTimeout, withRelayPool, type PoolLike, type PublishResult } from "./pool.js";
import { followsFromContact, ingestEvents, type Ingested } from "./verify-ingest.js";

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
): Promise<unknown[]> {
  const relays = relaysForTransport(profile);
  if (relays.length === 0 || filters.length === 0) return [];
  return withRelayPool(relays, (pool) => queryWithTimeout(pool, relays, filters), factory);
}

export async function loadFollows(profile: RelayProfile, pubkey: string, factory?: () => PoolLike): Promise<Set<string>> {
  const events = await fetchFilters(profile, [{ kinds: [3], authors: [pubkey], limit: 1 }], factory);
  const newest = events
    .filter((ev): ev is NostrEvent => !!ev && typeof ev === "object" && (ev as NostrEvent).kind === 3)
    .sort((a, b) => b.created_at - a.created_at)[0];
  return new Set(newest ? followsFromContact(newest) : []);
}

export async function loadBoard(profile: RelayProfile, owner: string, slug: string, factory?: () => PoolLike): Promise<Ingested> {
  const { buildStallBoardFilters, buildTaskResponsesFilter } = await import("./verify-ingest.js");
  const filters = buildStallBoardFilters({ ownerPubkey: owner, stallSlug: slug, limit: 200 });
  const first = await fetchFilters(profile, filters as unknown as Record<string, unknown>[], factory);
  const ingested = ingestEvents(first);
  const needIds = ingested.needs.map((n) => n.id);
  if (needIds.length) {
    const more = await fetchFilters(profile, [buildTaskResponsesFilter(needIds, { limit: 400 }) as unknown as Record<string, unknown>], factory);
    return ingestEvents([...first, ...more]);
  }
  return ingested;
}

export async function loadShelf(profile: RelayProfile, factory?: () => PoolLike): Promise<Ingested> {
  const events = await fetchFilters(profile, [
    { kinds: [30420], limit: 200 },
    { kinds: [30421], limit: 400 },
  ], factory);
  return ingestEvents(events);
}

export async function loadStores(profile: RelayProfile, authors: string[], factory?: () => PoolLike): Promise<Ingested> {
  const { buildCrawlRecordFilter } = await import("./verify-ingest.js");
  const authorChunks: string[][] = [];
  const list = authors.slice(0, 200);
  if (list.length) authorChunks.push(list);
  const filters = authorChunks.length
    ? authorChunks.map((chunk) => buildCrawlRecordFilter({ authors: chunk, includeLegacyNamespace: true, limit: 200 }))
    : [buildCrawlRecordFilter({ includeLegacyNamespace: true, limit: 50 })];
  const records = await fetchFilters(profile, filters as unknown as Record<string, unknown>[], factory);
  const reviews = await fetchFilters(profile, [{ kinds: [422], limit: 200 }], factory);
  return ingestEvents([...records, ...reviews]);
}
