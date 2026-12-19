/** NIP-51 kind 30000 follow-set ingest. Signer is the storage owner. Tips never affect membership. */
import { extractFollowSetPubkeys, isNewerReplaceable, NOSTR_KIND_FOLLOW_SET } from "../../../packages/core/src/trusted-crawlers";
import { NIP_CRAWL_NAMESPACE } from "./nostr-kinds";
import { verifyNostrEvent } from "./nostr-verify";
import { ipHash } from "./submissions";
import { takeAll, utcDayOf, type Limit } from "./ratelimit";
import type { NostrEventLine } from "./nostr-record-source";

/** Same caps as relay-ingest.ts. Duplicated here so follow-set storage does not import the ingest loop. */
export const FOLLOW_SET_MAX_BYTES = 65536;
const MAX_FUTURE_S = 600;

export const FOLLOW_SET_MEMBER_CAP = 200;
export const FOLLOW_SET_LIMITS = { perIpPerHour: 10, perPubkeyPerDay: 200, globalPerDay: 200 } as const;

const HEX64 = /^[0-9a-f]{64}$/;
const CTRL = /[\x00-\x1f\x7f\s]/;

export type FollowEvent = Required<Pick<NostrEventLine, "id" | "pubkey" | "sig" | "kind" | "created_at" | "tags" | "content">>;

export function followSetLimitKeys(ipBucket: string, pubkey: string, nowS: number): Limit[] {
  const hour = Math.floor(nowS / 3600);
  const day = utcDayOf(nowS * 1000);
  return [
    { k: `fset:ip:${ipBucket}:${hour}`, limit: FOLLOW_SET_LIMITS.perIpPerHour, ttlS: 7200 },
    { k: `fset:pk:${pubkey}:${day}`, limit: FOLLOW_SET_LIMITS.perPubkeyPerDay, ttlS: 2 * 86400 },
    { k: `fset:g:${day}`, limit: FOLLOW_SET_LIMITS.globalPerDay, ttlS: 2 * 86400 },
  ];
}

/** Unique valid p-tag pubkeys, uncapped, so a 201st tag is a reject rather than a silent truncate. */
export function allFollowPubkeys(tags: readonly (readonly string[])[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    if (!Array.isArray(t) || t[0] !== "p" || typeof t[1] !== "string") continue;
    const pk = t[1].trim().toLowerCase();
    if (!HEX64.test(pk) || out.includes(pk)) continue;
    out.push(pk);
  }
  return out;
}

export function validateFollowSet(
  ev: unknown,
  nowS: number,
  opts: { requireLabel?: boolean } = {},
): { ok: true; event: FollowEvent; d: string; members: string[] } | { ok: false; reason: string } {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return { ok: false, reason: "not an object" };
  const raw = ev as FollowEvent;
  if (JSON.stringify(raw).length > FOLLOW_SET_MAX_BYTES) return { ok: false, reason: "too large" };
  const v = verifyNostrEvent(raw, NOSTR_KIND_FOLLOW_SET);
  if (!v.ok) return { ok: false, reason: v.reason };
  if (!Array.isArray(raw.tags) || !raw.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) {
    return { ok: false, reason: "bad tags" };
  }
  if (raw.created_at > nowS + MAX_FUTURE_S) return { ok: false, reason: "future created_at" };
  const dTags = raw.tags.filter((t) => t[0] === "d" && typeof t[1] === "string");
  if (dTags.length !== 1) return { ok: false, reason: "missing d tag" };
  const d = dTags[0]![1]!;
  if (!d || d.length > 200 || CTRL.test(d)) return { ok: false, reason: "bad d tag" };
  if (opts.requireLabel && !raw.tags.some((t) => t[0] === "L" && t[1] === NIP_CRAWL_NAMESPACE)) {
    return { ok: false, reason: "30000 without L klickymart" };
  }
  const members = allFollowPubkeys(raw.tags);
  if (members.length < 1) return { ok: false, reason: "missing p tag" };
  if (members.length > FOLLOW_SET_MEMBER_CAP) return { ok: false, reason: "too many pubkeys" };
  // extractFollowSetPubkeys is the read cap the rest of the stack uses. Rejects already happened above.
  if (extractFollowSetPubkeys(raw, FOLLOW_SET_MEMBER_CAP).length !== members.length) return { ok: false, reason: "missing p tag" };
  return { ok: true, event: { ...raw, pubkey: raw.pubkey.toLowerCase() }, d, members };
}

/** NIP-01 replaceable upsert. Older created_at, or equal created_at with a higher id, does not win. */
export async function storeFollowSet(db: D1Database, ev: FollowEvent, members: string[], relay: string): Promise<{ stored: boolean }> {
  const pubkey = ev.pubkey.toLowerCase();
  const d = ev.tags.find((t) => t[0] === "d")![1]!;
  const membersJson = JSON.stringify(members);
  const raw = JSON.stringify(ev);
  const r = await db.prepare(
    `INSERT INTO follow_sets (pubkey, d, id, created_at, members_json, raw_json, relays) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(pubkey, d) DO UPDATE SET id=excluded.id, created_at=excluded.created_at, members_json=excluded.members_json, raw_json=excluded.raw_json, relays=excluded.relays
     WHERE excluded.created_at > follow_sets.created_at OR (excluded.created_at = follow_sets.created_at AND excluded.id < follow_sets.id)
     RETURNING id`,
  ).bind(pubkey, d, ev.id.toLowerCase(), ev.created_at, membersJson, raw, relay).first<{ id: string }>();
  return { stored: !!r };
}

export async function readFollowSet(db: D1Database, pubkey: string, d: string): Promise<{ id: string; created_at: number; raw_json: string } | null> {
  return db.prepare("SELECT id, created_at, raw_json FROM follow_sets WHERE pubkey = ? AND d = ?").bind(pubkey.toLowerCase(), d).first<{ id: string; created_at: number; raw_json: string }>();
}

/** True when `next` should replace `prev` under NIP-01. Exposed for tests of the tie-break the SQL copies. */
export function followSetIsNewer(next: Pick<FollowEvent, "id" | "created_at">, prev: Pick<FollowEvent, "id" | "created_at">): boolean {
  return isNewerReplaceable(next, prev);
}

export async function submitFollowSet(
  db: D1Database | undefined,
  bodyText: string,
  ctx: { salt: string; ip: string | null; nowS?: number; productionSaltMissing?: boolean },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const no = (status: number, code: string, message: string) => ({ status, body: { ok: false, error: { code, message } } });
  if (ctx.productionSaltMissing) return no(503, "not_configured", "rate-limit salt (SUBMIT_SALT) not configured");
  if (!db) return no(503, "no_db", "storage unavailable");
  if (bodyText.length > FOLLOW_SET_MAX_BYTES) return no(413, "too_large", "body too large");
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return no(400, "bad_json", "body must be a signed kind 30000 event"); }
  const nowS = ctx.nowS ?? Math.floor(Date.now() / 1000);
  const v = validateFollowSet(parsed, nowS, { requireLabel: false });
  if (!v.ok) {
    const code = v.reason === "too large" ? "too_large" : v.reason === "future created_at" ? "future_created_at" : v.reason === "too many pubkeys" ? "too_many_pubkeys" : "bad_event";
    return no(code === "too_large" ? 413 : 400, code, v.reason);
  }
  const bucket = ipHash(ctx.ip, ctx.salt, nowS * 1000) ?? "noip";
  let hit: Limit | null;
  try { hit = await takeAll(db, followSetLimitKeys(bucket, v.event.pubkey, nowS), nowS); }
  catch { return no(503, "rate_limit_unavailable", "rate limit storage unavailable"); }
  if (hit) {
    const message = hit.k.startsWith("fset:ip:") ? `max ${FOLLOW_SET_LIMITS.perIpPerHour} follow sets per hour`
      : hit.k.startsWith("fset:pk:") ? `max ${FOLLOW_SET_LIMITS.perPubkeyPerDay} follow sets per day for this key`
      : `max ${FOLLOW_SET_LIMITS.globalPerDay} follow sets per day`;
    return no(429, "rate_limited", message);
  }
  let stored: boolean;
  try { stored = (await storeFollowSet(db, v.event, v.members, "post")).stored; }
  catch { return no(503, "storage_unavailable", "follow set storage unavailable"); }
  return {
    status: stored ? 201 : 200,
    body: {
      ok: true,
      stored,
      replaced: stored,
      id: v.event.id.toLowerCase(),
      pubkey: v.event.pubkey,
      d: v.d,
      members: v.members.length,
      coordinate: `30000:${v.event.pubkey}:${v.d}`,
      note: stored ? "stored under the signer pubkey" : "not newer than the stored follow set",
    },
  };
}
