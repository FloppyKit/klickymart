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
