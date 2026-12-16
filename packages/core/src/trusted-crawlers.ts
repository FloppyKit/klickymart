import type { RecordRow } from "./normalize.js";

/** Canonical FloppyKitMapBot public key (hex). Not a secret. */
export const DEFAULT_CRAWLER_PUBKEY_HEX = "3ac44bd91d4a0544403a0dfe4edc468c0f4e1ec8a26f2b2f58e979abe34d3242";

const HEX64 = /^[0-9a-f]{64}$/i;

/** Parse a comma/whitespace-separated list of 64-hex pubkeys in operator priority order. */
export function parseTrustedCrawlers(raw: string | undefined | null, fallbackToDefault = true): string[] {
  const out: string[] = [];
  if (typeof raw === "string" && raw.trim()) {
    for (const token of raw.split(/[\s,]+/)) {
      const pk = token.trim().toLowerCase();
      if (HEX64.test(pk) && !out.includes(pk)) out.push(pk);
    }
  }
  if (!out.length && fallbackToDefault) return [DEFAULT_CRAWLER_PUBKEY_HEX];
  return out;
}

export function discoverCrawlerPubkeyHex(rows: RecordRow[]): string | null {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const pk = row.pubkey?.toLowerCase();
    if (!pk || !HEX64.test(pk)) continue;
    counts.set(pk, (counts.get(pk) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestN = 0;
  for (const [pk, n] of counts) {
    if (n > bestN) {
      best = pk;
      bestN = n;
    }
  }
  return best;
}

export interface CrawlEventCandidate {
  id: string;
  pubkey: string;
  created_at: number;
  d: string;
}

/**
 * NIP-01 addressable tie-break for a single (pubkey, d) pair:
 * higher created_at wins; on exact created_at tie, lexicographically lower id wins.
 */
export function isNewerReplaceable(candidate: Pick<CrawlEventCandidate, "id" | "created_at">, current: Pick<CrawlEventCandidate, "id" | "created_at">): boolean {
  if (candidate.created_at !== current.created_at) return candidate.created_at > current.created_at;
  return candidate.id.toLowerCase() < current.id.toLowerCase();
}

/**
 * Select one winning event per domain from a set of verified kind-31420 events:
 * 1. Reject any event whose pubkey is not in trustedCrawlers (Sybil defense).
 * 2. Deduplicate each (pubkey, d) using strict NIP-01 tie-breaking.
 * 3. Across multiple trusted crawlers for the same domain, pick deterministically by:
 *    operator trust-list order first (index 0 beats index 1), else newer created_at, else lower id.
 *    No global reputation score; tips and claims never affect selection.
 */
export function selectBestCrawlEvents<T extends CrawlEventCandidate>(
  events: readonly T[],
  trustedCrawlers: readonly string[],
): Map<string, T> {
  const priority = new Map<string, number>();
  trustedCrawlers.forEach((pk, i) => {
    const norm = pk.trim().toLowerCase();
    if (HEX64.test(norm) && !priority.has(norm)) priority.set(norm, i);
  });
  if (priority.size === 0) return new Map();

  // Step 1 & 2: per-(pubkey, domain) NIP-01 replaceable winner
  const byPubkeyDomain = new Map<string, T>();
  for (const ev of events) {
    const pk = ev.pubkey.toLowerCase();
    if (!priority.has(pk)) continue;
    const d = ev.d.trim().toLowerCase();
    if (!d) continue;
    const key = `${pk}\0${d}`;
    const prev = byPubkeyDomain.get(key);
    if (!prev || isNewerReplaceable(ev, prev)) {
      byPubkeyDomain.set(key, ev);
    }
  }

  // Step 3: deterministic cross-crawler winner per domain
  const byDomain = new Map<string, T>();
  for (const ev of byPubkeyDomain.values()) {
    const d = ev.d.trim().toLowerCase();
    const prev = byDomain.get(d);
    if (!prev) {
      byDomain.set(d, ev);
      continue;
    }
    const pNew = priority.get(ev.pubkey.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    const pOld = priority.get(prev.pubkey.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    if (pNew < pOld) {
      byDomain.set(d, ev);
    } else if (pNew === pOld && isNewerReplaceable(ev, prev)) {
      byDomain.set(d, ev);
    }
  }
  return byDomain;
}

/** NIP-51 Follow Set kind used for curated trusted-crawler lists (`30000:<owner>:<d>`). */
export const NOSTR_KIND_FOLLOW_SET = 30000;

export interface Nip51Coordinate {
  kind: 30000;
  pubkey: string;
  d: string;
  raw: string;
}

/** Parse a NIP-51 kind-30000 coordinate (`30000:<64-hex-pubkey>:<d-tag>`). */
export function parseNip51Coordinate(raw: string | undefined | null): Nip51Coordinate | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || /[\x00-\x1f\x7f\s]/.test(s)) return null;
  const parts = s.split(":");
  if (parts.length < 3 || parts[0] !== "30000") return null;
  const pubkey = parts[1]!.toLowerCase();
  if (!HEX64.test(pubkey)) return null;
  const d = parts.slice(2).join(":");
  if (!d || d.length > 200) return null;
  return { kind: 30000, pubkey, d, raw: `30000:${pubkey}:${d}` };
}

export interface FollowSetCandidate {
  id: string;
  kind: number;
  pubkey: string;
  created_at: number;
  tags: readonly (readonly string[])[];
}

/**
 * Pick the winning NIP-51 kind-30000 follow-set event for (ownerPubkey, dTag):
 * - Rejects any author != ownerPubkey (Sybil defense).
 * - Uses strict NIP-01 addressable tie-breaking (highest created_at, lowest id).
 * Caller MUST verify BIP-340 event signatures before passing events here.
 */
export function selectBestFollowSetEvent<T extends FollowSetCandidate>(
  events: readonly T[],
  ownerPubkey: string,
  dTag: string,
): T | null {
  const owner = ownerPubkey.trim().toLowerCase();
  if (!HEX64.test(owner) || !dTag) return null;
  let best: T | null = null;
  for (const ev of events) {
    if (ev.kind !== NOSTR_KIND_FOLLOW_SET) continue;
    if (ev.pubkey.toLowerCase() !== owner) continue;
    const d = ev.tags.find((t) => Array.isArray(t) && t[0] === "d" && typeof t[1] === "string")?.[1];
    if (d !== dTag) continue;
    if (!best || isNewerReplaceable(ev, best)) {
      best = ev;
    }
  }
  return best;
}

/** Extract ordered unique 64-hex crawler pubkeys from a verified NIP-51 follow-set event. */
export function extractFollowSetPubkeys(event: Pick<FollowSetCandidate, "tags">, maxPubkeys = 500): string[] {
  const out: string[] = [];
  const cap = Math.max(1, Math.min(500, maxPubkeys));
  for (const t of event.tags) {
    if (!Array.isArray(t) || t[0] !== "p" || typeof t[1] !== "string") continue;
    const pk = t[1].trim().toLowerCase();
    if (!HEX64.test(pk) || out.includes(pk)) continue;
    out.push(pk);
    if (out.length >= cap) break;
  }
  return out;
}

/** Merge two ordered trusted-crawler lists preserving primary priority first. */
export function mergeTrustedCrawlers(primary: readonly string[], secondary: readonly string[], maxPubkeys = 500): string[] {
  const out: string[] = [];
  const cap = Math.max(1, Math.min(500, maxPubkeys));
  for (const list of [primary, secondary]) {
    for (const raw of list) {
      const pk = raw.trim().toLowerCase();
      if (!HEX64.test(pk) || out.includes(pk)) continue;
      out.push(pk);
      if (out.length >= cap) return out;
    }
  }
  return out;
}
