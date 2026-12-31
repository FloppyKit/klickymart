/** Trusted-crawler store directory filters. Ordering stays follows-first, then newest. */

import type { ParsedCrawlRecord } from "@klickymart/protocol";
import { filterOnly } from "./order.js";

/** FloppyKitMapBot public pubkey. Not a secret. */
export const DEFAULT_CRAWLER_PUBKEY = "3ac44bd91d4a0544403a0dfe4edc468c0f4e1ec8a26f2b2f58e979abe34d3242";

export const TRUSTED_CRAWLER_STORAGE_KEY = "km-client-trusted-crawlers";
export const TRUSTED_CRAWLER_LIST_STORAGE_KEY = "km-client-trusted-crawler-list";

export function parseNip51Coord(
  raw: string,
  decodeKey: (input: string) => string | null,
): { pubkey: string; d: string; raw: string } | null {
  const s = raw.trim();
  if (!s || /[\x00-\x1f\x7f\s]/.test(s)) return null;
  const parts = s.split(":");
  if (parts.length < 3 || parts[0] !== "30000") return null;
  const pubkey = decodeKey(parts[1]!);
  if (!pubkey || !HEX64.test(pubkey)) return null;
  const d = parts.slice(2).join(":");
  if (!d || d.length > 200) return null;
  return { pubkey, d, raw: `30000:${pubkey}:${d}` };
}

const HEX64 = /^[0-9a-f]{64}$/;

export interface StoreFilters {
  query: string;
  pay: string;
  btcpriv: string;
  guest: boolean;
  tosOk: boolean;
  reachable: boolean;
}

export function emptyStoreFilters(): StoreFilters {
  return { query: "", pay: "", btcpriv: "", guest: false, tosOk: false, reachable: false };
}

export function parsePubkeyList(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const s = part.trim().toLowerCase();
    if (HEX64.test(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

export function trustedAuthorSet(pubkeys: readonly string[], follows: ReadonlySet<string>, includeFollows: boolean): Set<string> {
  const set = new Set(pubkeys.map((p) => p.toLowerCase()).filter((p) => HEX64.test(p)));
  if (includeFollows) {
    for (const f of follows) if (HEX64.test(f.toLowerCase())) set.add(f.toLowerCase());
  }
  return set;
}

export function storeMatches(rec: ParsedCrawlRecord, filters: StoreFilters): boolean {
  const q = filters.query.trim().toLowerCase();
  if (q) {
    const name = typeof rec.record.name === "string" ? rec.record.name.toLowerCase() : "";
    if (!rec.domain.includes(q) && !name.includes(q)) return false;
  }
  if (filters.pay && !rec.labels.includes(`pay:${filters.pay}`)) return false;
  if (filters.btcpriv && !rec.labels.includes(`btcpriv:${filters.btcpriv}`)) return false;
  if (filters.guest && !rec.labels.includes("guest:yes")) return false;
  if (filters.tosOk && !rec.labels.includes("tos:ok")) return false;
  if (filters.reachable && rec.status !== "crawled") return false;
  return true;
}

export function filterStores(records: readonly ParsedCrawlRecord[], filters: StoreFilters): ParsedCrawlRecord[] {
  return filterOnly(records, (rec) => storeMatches(rec, filters));
}

function nip01Newer(a: { created_at: number; id: string }, b: { created_at: number; id: string }): boolean {
  if (a.created_at !== b.created_at) return a.created_at > b.created_at;
  return a.id.toLowerCase() < b.id.toLowerCase();
}

/**
 * One card per domain. Untrusted authors never win, even on a Sybil-only domain.
 * Priority is trustedOrder index, then allowedFollows, then NIP-01. No scores, no tips.
 */
export function selectWinningStores(
  records: readonly ParsedCrawlRecord[],
  trustedOrder: readonly string[],
  allowedFollows: ReadonlySet<string> = new Set(),
): { winners: ParsedCrawlRecord[]; scoutCountByDomain: Map<string, number> } {
  const priority = new Map<string, number>();
  for (const raw of trustedOrder) {
    if (typeof raw !== "string") continue;
    const pk = raw.trim().toLowerCase();
    if (!HEX64.test(pk) || priority.has(pk)) continue;
    priority.set(pk, priority.size);
  }
  const follows = new Set<string>();
  for (const raw of allowedFollows) {
    if (typeof raw !== "string") continue;
    const pk = raw.trim().toLowerCase();
    if (HEX64.test(pk)) follows.add(pk);
  }
  const byPair = new Map<string, ParsedCrawlRecord>();
  for (const rec of records) {
    if (!rec || typeof rec.pubkey !== "string" || typeof rec.domain !== "string") continue;
    const pubkey = rec.pubkey.trim().toLowerCase();
    const domain = rec.domain.trim().toLowerCase();
    if (!priority.has(pubkey) && !follows.has(pubkey)) continue;
    if (!domain) continue;
    const normalized = { ...rec, pubkey, domain };
    const key = `${pubkey}:${domain}`;
    const prev = byPair.get(key);
    if (!prev || nip01Newer(normalized, prev)) byPair.set(key, normalized);
  }
  const scouts = new Map<string, Set<string>>();
  for (const rec of byPair.values()) {
    let set = scouts.get(rec.domain);
    if (!set) {
      set = new Set();
      scouts.set(rec.domain, set);
    }
    set.add(rec.pubkey);
  }
  const scoutCountByDomain = new Map<string, number>();
  for (const [domain, set] of scouts) scoutCountByDomain.set(domain, set.size);
  const byDomain = new Map<string, ParsedCrawlRecord>();
  for (const rec of byPair.values()) {
    const prev = byDomain.get(rec.domain);
    if (!prev || storeBeats(rec, prev, priority, follows)) byDomain.set(rec.domain, rec);
  }
  return { winners: [...byDomain.values()], scoutCountByDomain };
}

function storeBeats(
  candidate: ParsedCrawlRecord,
  current: ParsedCrawlRecord,
  priority: ReadonlyMap<string, number>,
  follows: ReadonlySet<string>,
): boolean {
  const tier = (pk: string) => (priority.has(pk) ? 0 : follows.has(pk) ? 1 : 2);
  const candidateTier = tier(candidate.pubkey);
  const currentTier = tier(current.pubkey);
  if (candidateTier !== currentTier) return candidateTier < currentTier;
  if (candidateTier === 0) {
    const candidateIndex = priority.get(candidate.pubkey) ?? Number.MAX_SAFE_INTEGER;
    const currentIndex = priority.get(current.pubkey) ?? Number.MAX_SAFE_INTEGER;
    if (candidateIndex !== currentIndex) return candidateIndex < currentIndex;
  }
  return nip01Newer(candidate, current);
}

export interface StoreReview {
  id: string;
  pubkey: string;
  created_at: number;
  domain: string;
  note: string;
}

export function reviewDomain(tags: readonly (readonly string[])[]): string | null {
  const a = tags.find((t) => t[0] === "a" && typeof t[1] === "string" && t[1].startsWith("31420:"));
  if (!a) return null;
  const parts = a[1]!.split(":");
  if (parts.length < 3) return null;
  return parts.slice(2).join(":").toLowerCase();
}
