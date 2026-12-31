/** Client-side verification. Future-skewed events never reach a shelf. */

import {
  buildCrawlRecordFilter,
  buildNip99ListingsFilter,
  buildStallBoardFilters,
  buildTaskResponsesFilter,
  parseCrawlRecordEvent,
  parseNip99ListingEvent,
  parseStallEvent,
  parseStallOfferEvent,
  parseTaskAcceptanceEvent,
  parseTaskFulfillmentEvent,
  parseTaskNeedEvent,
  verifyNostrEvent,
  type NostrEvent,
  type ParsedCrawlRecord,
  type ParsedNip99Listing,
  type ParsedStall,
  type ParsedStallOffer,
  type ParsedTaskAcceptance,
  type ParsedTaskFulfillment,
  type ParsedTaskNeed,
} from "@klickymart/protocol";
import { isFutureSkewed } from "./order.js";
import { reviewDomain, type StoreReview } from "./stores.js";

export interface Ingested {
  stalls: ParsedStall[];
  offers: ParsedStallOffer[];
  needs: ParsedTaskNeed[];
  fulfillments: ParsedTaskFulfillment[];
  acceptances: ParsedTaskAcceptance[];
  stores: ParsedCrawlRecord[];
  reviews: StoreReview[];
  nip99Listings: ParsedNip99Listing[];
}

function asEvent(raw: unknown, nowS: number): NostrEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const ev = raw as NostrEvent;
  if (typeof ev.created_at !== "number" || isFutureSkewed(ev.created_at, nowS)) return null;
  const v = verifyNostrEvent(ev);
  return v.ok ? ev : null;
}

export function ingestEvents(rawEvents: readonly unknown[], nowS = Math.floor(Date.now() / 1000)): Ingested {
  const stalls: ParsedStall[] = [];
  const offers: ParsedStallOffer[] = [];
  const needs: ParsedTaskNeed[] = [];
  const fulfillments: ParsedTaskFulfillment[] = [];
  const acceptances: ParsedTaskAcceptance[] = [];
  const stores: ParsedCrawlRecord[] = [];
  const reviews: StoreReview[] = [];
  const nip99Listings: ParsedNip99Listing[] = [];
  const seen = new Set<string>();
  for (const raw of rawEvents) {
    const ev = asEvent(raw, nowS);
    if (!ev || seen.has(ev.id) || isFutureSkewed(ev.created_at, nowS)) continue;
    seen.add(ev.id);
    if (ev.kind === 30420) {
      const p = parseStallEvent(ev);
      if (p.ok) stalls.push(p.value);
    } else if (ev.kind === 30421) {
      const p = parseStallOfferEvent(ev);
      if (p.ok) offers.push(p.value);
    } else if (ev.kind === 30402) {
      const p = parseNip99ListingEvent(ev);
      if (p.ok) nip99Listings.push(p.value);
    } else if (ev.kind === 420) {
      const p = parseTaskNeedEvent(ev);
      if (p.ok) needs.push(p.value);
    } else if (ev.kind === 421) {
      const p = parseTaskFulfillmentEvent(ev);
      if (p.ok) fulfillments.push(p.value);
    } else if (ev.kind === 422) {
      const task = parseTaskAcceptanceEvent(ev);
      if (task.ok && task.value.payout_rail) acceptances.push(task.value);
      else if (task.ok) acceptances.push(task.value);
      const domain = reviewDomain(ev.tags);
      const taskMarkers = ev.tags.some((t) => t[0] === "e" && t[3] === "need");
      if (domain && !taskMarkers) {
        reviews.push({ id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, domain, note: ev.content });
      }
    } else if (ev.kind === 31420) {
      const p = parseCrawlRecordEvent(ev, { acceptLegacyNamespace: true });
      if (p.ok) stores.push(p.value);
    }
  }
  return {
    stalls,
    offers: newestByKey(offers, (o) => `${o.pubkey}:${o.d}`),
    needs,
    fulfillments,
    acceptances,
    stores,
    reviews,
    nip99Listings: newestByKey(nip99Listings, (l) => `${l.pubkey}:${l.d}`),
  };
}

export function newestByKey<T extends { created_at: number; id: string }>(items: readonly T[], key: (item: T) => string): T[] {
  const map = new Map<string, T>();
  for (const item of items) {
    const prev = map.get(key(item));
    if (!prev || item.created_at > prev.created_at || (item.created_at === prev.created_at && item.id < prev.id)) {
      map.set(key(item), item);
    }
  }
  return [...map.values()];
}

export { buildCrawlRecordFilter, buildNip99ListingsFilter, buildStallBoardFilters, buildTaskResponsesFilter };

/** Matches Worker and community-node follow-set member cap. */
export const FOLLOW_SET_MEMBER_CAP = 90;

export function followsFromContact(ev: unknown, nowS = Math.floor(Date.now() / 1000)): string[] {
  const parsed = asEvent(ev, nowS);
  if (!parsed || parsed.kind !== 3) return [];
  return parsed.tags.filter((t) => t[0] === "p" && /^[0-9a-f]{64}$/.test(t[1] ?? "")).map((t) => t[1]!);
}

/** Verify every kind-3 candidate (signature, skew, author) before picking the newest. */
export function followsFromEvents(events: readonly unknown[], viewerPubkey: string, nowS = Math.floor(Date.now() / 1000)): string[] {
  const viewer = viewerPubkey.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(viewer)) return [];
  const verified: NostrEvent[] = [];
  for (const raw of events) {
    const ev = asEvent(raw, nowS);
    if (!ev || ev.kind !== 3 || ev.pubkey.toLowerCase() !== viewer) continue;
    verified.push(ev);
  }
  verified.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const newest = verified[0];
  return newest ? followsFromContact(newest, nowS) : [];
}

/** Verify every NIP-51 kind-30000 follow-set candidate (sig, skew, author, d-tag) before picking newest. */
export function followSetFromEvents(
  events: readonly unknown[],
  ownerPubkey: string,
  dTag: string,
  nowS = Math.floor(Date.now() / 1000),
): string[] {
  const owner = ownerPubkey.trim().toLowerCase();
  const slug = dTag.trim();
  if (!/^[0-9a-f]{64}$/.test(owner) || !slug) return [];
  const verified: NostrEvent[] = [];
  for (const raw of events) {
    const ev = asEvent(raw, nowS);
    if (!ev || ev.kind !== 30000 || ev.pubkey.toLowerCase() !== owner) continue;
    const d = ev.tags.find((t) => t[0] === "d" && typeof t[1] === "string")?.[1];
    if (d !== slug) continue;
    verified.push(ev);
  }
  verified.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const newest = verified[0];
  if (!newest) return [];
  const out: string[] = [];
  for (const t of newest.tags) {
    if (t[0] !== "p" || typeof t[1] !== "string") continue;
    const pk = t[1].trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(pk) && !out.includes(pk)) out.push(pk);
    if (out.length >= FOLLOW_SET_MEMBER_CAP) break;
  }
  return out;
}
