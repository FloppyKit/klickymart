/**
 * GO-KM-STALL: the thin in-person stall card. Free to post and free to read; KlickyMart holds no keys and no funds and
 * the site never sees an nsec. One card is one addressable kind 30420 event signed by its author; `d` is the author's own
 * slug. The content is a JSON object and nothing else, with exactly six keys (link optional). There is no score, no rank,
 * no tip weight, no host list and no file host here: the only order is "the viewer's own follows first, then newest
 * first", and a person has to show up to finish.
 */
import { NOSTR_KIND_STALL } from "./nostr-kinds";
import { verifyNostrEvent } from "./nostr-verify";
import { areaPick, normalizeCountry, normalizeMetro, type AreaPick } from "./areas";
import { takeAll, utcDayOf, type Limit } from "./ratelimit";
import { ipHash } from "./submissions";

/** The six card fields, in display order. `link` is the only optional one. */
export const STALL_FIELDS = ["name", "offer", "place", "when", "pay", "link"] as const;
export type StallField = (typeof STALL_FIELDS)[number];

/** GO-KM-AREA: the two area keys a new card may carry. They are codes, not free text, so they are never run through
 *  `fieldText`: membership on the closed lists in areas.ts is the whole check. */
export const STALL_AREA_FIELDS = ["country", "metro"] as const;

export const STALL_LIMITS = {
  name: 80,
  offer: 140,
  place: 120,
  when: 80,
  pay: 120,
  link: 200,
  slug: 64,
  /** A page cap, not a rank. Followed authors fill the page first. */
  pageCap: 100,
  maxBytes: 8192,
  maxFollowsBytes: 65536,
};

export interface StallCard {
  id: string;
  pubkey: string;
  d: string;
  name: string;
  offer: string;
  place: string;
  when: string;
  pay: string;
  link: string | null;
  created_at: number;
  /** GO-KM-AREA: the stored columns, never a parse of `place`. Null on a card stored before the area migration and
   *  null metro when the author did not pick one. */
  country: string | null;
  metro: string | null;
}

/** A validated card plus the whole signed event we keep as raw_json. */
export interface ParsedStall {
  card: StallCard;
  raw: unknown;
}

export interface StallFollows {
  pubkey: string;
  created_at: number;
  followed: string[];
}

type Res<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
const fail = (code: string, message: string): Res<never> => ({ ok: false, code, message });

export const HEX64 = /^[0-9a-f]{64}$/;
export const SLUG = /^[a-z0-9-]{1,64}$/;
/** A field is one line of plain text: no newlines, no HTML, no control characters. Escaping happens on the way out. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The one field check for both shelves: a stall card (GO-KM-STALL) and an offer (GO-KM-OFFER) reuse it. */
export function fieldText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  if (v.length < 1 || v.length > max) return null;
  if (/[\r\n]/.test(v)) return null;
  if (/[<>]/.test(v)) return null; // HTML is refused, not sanitized
  if (CONTROL.test(v)) return null;
  return v;
}

export function fieldLink(v: unknown): { ok: true; value: string | null } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== "string" || v.length < 1 || v.length > STALL_LIMITS.link) return { ok: false };
  if (/[\r\n<>]/.test(v) || CONTROL.test(v)) return { ok: false };
  if (!/^https?:\/\/\S+$/.test(v)) return { ok: false };
  return { ok: true, value: v };
}

/** Strict parse of a signed stall card: NIP-01 id + signature, kind 30420, a valid `d`, and the six content keys only. */
export function parseStallEvent(input: unknown): Res<ParsedStall> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("bad_event", "body must be a signed Nostr event JSON object");
  const ev = input as Record<string, unknown>;
  if ("nsec" in ev || "privkey" in ev || "seckey" in ev) return fail("secret_sent", "never send a secret key; sign locally and send only the signed event");
  const v = verifyNostrEvent(ev as never, NOSTR_KIND_STALL);
  if (!v.ok) return fail(v.reason.startsWith("wrong kind") ? "bad_kind" : "bad_signature", v.reason);
  const tags = ev.tags as unknown[];
  if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) return fail("bad_tags", "tags must be arrays of strings");
  const d = (tags as string[][]).find((t) => t[0] === "d")?.[1];
  if (!d || !SLUG.test(d)) return fail("bad_d", `need one ["d","<slug>"] tag: 1-${STALL_LIMITS.slug} chars of [a-z0-9-]`);
  let c: unknown;
  try { c = JSON.parse(ev.content as string); } catch { return fail("bad_content", "content must be a JSON object"); }
  if (!c || typeof c !== "object" || Array.isArray(c)) return fail("bad_content", "content must be a JSON object");
  const content = c as Record<string, unknown>;
  const allowed = new Set<string>([...STALL_FIELDS, ...STALL_AREA_FIELDS]);
  for (const k of Object.keys(content)) {
    if (!allowed.has(k)) return fail("unknown_key", `unknown content key "${k}"; only ${allowedKeys()}`);
  }
  const out: Partial<Record<StallField, string | null>> = {};
  for (const f of ["name", "offer", "place", "when", "pay"] as const) {
    const text = fieldText(content[f], STALL_LIMITS[f]);
    if (text === null) return fail(`bad_${f}`, `${f} must be a string of 1-${STALL_LIMITS[f]} chars, one line, no HTML`);
    out[f] = text;
  }
  const link = fieldLink(content.link);
  if (!link.ok) return fail("bad_link", `link must be an http or https URL of at most ${STALL_LIMITS.link} chars`);
  // GO-KM-AREA: a new card must carry a country from the closed list; a metro is optional, only for `us`, and only
  // from the closed slug list. `place` is never parsed into either.
  if (!("country" in content)) return fail("bad_country", "country is required: one ISO 3166-1 alpha-2 code from the closed list");
  const country = normalizeCountry(content.country);
  if (country === null) return fail("bad_country", "country must be one ISO 3166-1 alpha-2 code from the closed list (gb, not uk)");
  let metro: string | null = null;
  if (content.metro !== undefined && content.metro !== null) {
    metro = normalizeMetro(content.metro);
    if (metro === null) return fail("bad_metro", "metro must be one slug from the closed US metro list, or omitted");
    if (country !== "us") return fail("bad_metro", "metro is only allowed when country is us");
  }
  return {
    ok: true,
    value: {
      card: {
        id: String(ev.id).toLowerCase(),
        pubkey: String(ev.pubkey).toLowerCase(),
        d,
        name: out.name as string,
        offer: out.offer as string,
        place: out.place as string,
        when: out.when as string,
        pay: out.pay as string,
        link: link.value,
        created_at: ev.created_at as number,
        country,
        metro,
      },
      raw: input,
    },
  };
}

/** The content keys a stall card may carry, for the one error message. */
function allowedKeys(): string {
  return [...STALL_FIELDS, ...STALL_AREA_FIELDS].join(", ");
}

/** Strict parse of a signed kind 3: the `p` tags are that signer's follow list. A bare list of pubkeys is refused. */
export function parseFollowsEvent(input: unknown): Res<StallFollows> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("bad_event", "body must be a signed Nostr event JSON object");
  const ev = input as Record<string, unknown>;
  if ("nsec" in ev || "privkey" in ev || "seckey" in ev) return fail("secret_sent", "never send a secret key; sign locally and send only the signed event");
  const v = verifyNostrEvent(ev as never, 3);
  if (!v.ok) return fail(v.reason.startsWith("wrong kind") ? "bad_kind" : "bad_signature", v.reason);
  const tags = ev.tags as unknown[];
  if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) return fail("bad_tags", "tags must be arrays of strings");
  const followed: string[] = [];
  for (const t of tags as string[][]) {
    if (t[0] !== "p" || typeof t[1] !== "string") continue;
    const p = t[1].toLowerCase();
    if (!HEX64.test(p)) return fail("bad_p", "every p tag must be a 64-hex pubkey");
    if (!followed.includes(p)) followed.push(p);
  }
  return { ok: true, value: { pubkey: String(ev.pubkey).toLowerCase(), created_at: ev.created_at as number, followed } };
}

export type StoreOutcome = "stored" | "duplicate" | "kept";

/** Higher created_at replaces, equal keeps the stored id, lower does not replace; the same id is idempotent. */
export async function storeStallCard(db: D1Database, parsed: ParsedStall): Promise<StoreOutcome> {
  const card = parsed.card;
  const raw = JSON.stringify(parsed.raw);
  const prev = await db.prepare("SELECT id, created_at FROM stall_cards WHERE pubkey = ? AND d = ?").bind(card.pubkey, card.d).first<{ id: string; created_at: number }>();
  if (!prev) {
    await db.prepare("INSERT OR IGNORE INTO stall_cards (pubkey, d, id, created_at, raw_json, country, metro) VALUES (?,?,?,?,?,?,?)")
      .bind(card.pubkey, card.d, card.id, card.created_at, raw, card.country, card.metro).run();
    return "stored";
  }
  if (prev.id === card.id) return "duplicate";
  if (card.created_at <= prev.created_at) return "kept";
  // GO-KM-AREA: a replace carries the new country and metro with the new content, so the columns never drift from the
  // stored signed event.
  await db.prepare("UPDATE stall_cards SET id = ?, created_at = ?, raw_json = ?, country = ?, metro = ? WHERE pubkey = ? AND d = ? AND created_at < ?")
    .bind(card.id, card.created_at, raw, card.country, card.metro, card.pubkey, card.d, card.created_at).run();
  return "stored";
}

/** Same replace rule on created_at. The stored list is the newest signed kind 3 we hold for that key. */
export async function storeStallFollows(db: D1Database, f: StallFollows): Promise<StoreOutcome> {
  const raw = JSON.stringify(f.followed);
  const prev = await db.prepare("SELECT created_at FROM stall_follows WHERE pubkey = ?").bind(f.pubkey).first<{ created_at: number }>();
  if (!prev) {
    await db.prepare("INSERT OR IGNORE INTO stall_follows (pubkey, created_at, followed_json) VALUES (?,?,?)").bind(f.pubkey, f.created_at, raw).run();
    return "stored";
  }
  if (f.created_at <= prev.created_at) return "kept";
  await db.prepare("UPDATE stall_follows SET created_at = ?, followed_json = ? WHERE pubkey = ? AND created_at < ?").bind(f.created_at, raw, f.pubkey, f.created_at).run();
  return "stored";
}

/** A `viewer=` value is only a key when it is a 64-hex pubkey; anything else is no viewer at all. */
export function viewerKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  return HEX64.test(v) ? v : null;
}

/** The public card shape. GO-KM-OFFER adds `offers`: this card's stored offers (newest first), [] when it has none.
 *  An offer is not a score, not a rank and not a sort key: the card order is unchanged. GO-KM-AREA adds `country` and
 *  `metro` at the end: the stored columns, each a lowercase string or null, and never a rank. */
export function stallItem(c: StallCard, offers: unknown[] = []): Record<string, unknown> {
  return { id: c.id, pubkey: c.pubkey, d: c.d, name: c.name, offer: c.offer, place: c.place, when: c.when, pay: c.pay, link: c.link, created_at: c.created_at, offers, country: c.country, metro: c.metro };
}

interface Row { id: string; pubkey: string; d: string; created_at: number; raw_json: string; country: string | null; metro: string | null }

/** The six fields of a stored card, read straight out of the signed event we kept. GO-KM-AREA: a stored card whose
 *  signed content has no `country` key is still a card (country null): it is not dropped and `parseStallEvent` is not run
 *  on the way out. The item's country and metro are the columns, not a parse of `place`. */
function cardFromRow(r: Row): StallCard | null {
  let content: Record<string, unknown>;
  try {
    const ev = JSON.parse(r.raw_json) as { content?: unknown };
    const c = JSON.parse(String(ev.content));
    if (!c || typeof c !== "object" || Array.isArray(c)) return null;
    content = c as Record<string, unknown>;
  } catch { return null; }
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const link = typeof content.link === "string" && content.link ? content.link : null;
  const code = (v: string | null) => (typeof v === "string" && v ? v : null);
  return { id: r.id, pubkey: r.pubkey, d: r.d, name: text(content.name), offer: text(content.offer), place: text(content.place), when: text(content.when), pay: text(content.pay), link, created_at: r.created_at, country: code(r.country), metro: code(r.metro) };
}

export interface StallList { items: StallCard[]; followsLoaded: boolean; viewer: string | null }

/** Stored cards in the one order the GO allows: followed authors first (when the viewer has a stored kind 3), then
 *  newest created_at first with the event id ascending as the tie-break. Capped at pageCap. Never reads a relay.
 *  The follow list is one bound parameter (json_each), so a long list cannot blow the SQL variable cap and blank the wall.
 *
 *  GO-KM-AREA: an area pick is one `AND country = ?` (and `AND metro = ?`) on every select, applied BEFORE the page cap
 *  and in both follow bands, with bound values only (never `IN (?,?,...)`). It hides cards and never reorders them. If a
 *  query with the area clause throws, it is retried once without that clause (follows still applied when that part
 *  works): a broken area clause must never become an empty wall. A query that succeeds with zero rows is a real empty
 *  shelf. */
export async function listStallCards(db: D1Database | undefined, viewerRaw: string | null | undefined, areaRaw?: AreaPick | null): Promise<StallList> {
  const viewer = viewerKey(viewerRaw);
  if (!db) return { items: [], followsLoaded: false, viewer };
  let followed: string[] = [];
  let followsLoaded = false;
  if (viewer) {
    try {
      const row = await db.prepare("SELECT followed_json FROM stall_follows WHERE pubkey = ?").bind(viewer).first<{ followed_json: string }>();
      if (row) {
        followsLoaded = true;
        try {
          const a = JSON.parse(row.followed_json) as unknown;
          if (Array.isArray(a)) followed = a.filter((x): x is string => typeof x === "string" && HEX64.test(x));
        } catch { /* a malformed stored list is an empty list, never a rank */ }
      }
    } catch { /* migration pending */ }
  }
  const cap = STALL_LIMITS.pageCap;
  const sql = "SELECT id, pubkey, d, created_at, raw_json, country, metro FROM stall_cards";
  const order = "ORDER BY created_at DESC, id ASC";
  // The applied pick, already normalized by areaPick(); NO_AREA hides nothing.
  const area = areaPick(areaRaw?.country ?? null, areaRaw?.metro ?? null);
  const areaWhere: string[] = [];
  const areaBinds: string[] = [];
  if (area.country) {
    areaWhere.push("country = ?");
    areaBinds.push(area.country);
    if (area.metro) {
      areaWhere.push("metro = ?");
      areaBinds.push(area.metro);
    }
  }
  const where = (base: string | null, withArea: boolean): string => {
    const parts = base ? [base] : [];
    if (withArea) parts.push(...areaWhere);
    return parts.length ? ` WHERE ${parts.join(" AND ")}` : "";
  };
  const binds = (base: string[], withArea: boolean): string[] => (withArea ? [...base, ...areaBinds] : base);
  const newest = (withArea: boolean) =>
    db.prepare(`${sql}${where(null, withArea)} ${order} LIMIT ${cap}`).bind(...binds([], withArea)).all<Row>();
  const rows: Row[] = [];
  // One read of the whole wall under one area clause (on or off), in both follow bands when the viewer has a list.
  const read = async (withArea: boolean): Promise<Row[]> => {
    if (followsLoaded && followed.length) {
      const list = JSON.stringify(followed);
      const band1 = await db.prepare(`${sql}${where("pubkey IN (SELECT value FROM json_each(?))", withArea)} ${order} LIMIT ${cap}`)
        .bind(...binds([list], withArea)).all<Row>();
      const band2 = await db.prepare(`${sql}${where("pubkey NOT IN (SELECT value FROM json_each(?))", withArea)} ${order} LIMIT ${cap}`)
        .bind(...binds([list], withArea)).all<Row>();
      return [...(band1.results ?? []), ...(band2.results ?? [])];
    }
    return (await newest(withArea)).results ?? [];
  };
  try {
    rows.push(...(await read(true)));
  } catch {
    // GO-KM-AREA: the area clause failed, not the shelf. Retry once without it (follows still applied when they work).
    try {
      rows.push(...(await read(false)));
    } catch {
      // A failed band query must not hide the shelf either. Newest-first is the same order as a viewer with no list.
      followsLoaded = false;
      try {
        rows.push(...((await newest(false)).results ?? []));
      } catch { /* migration pending: an empty shelf, not an error */ }
    }
  }
  const items: StallCard[] = [];
  for (const r of rows) {
    const c = cardFromRow(r);
    if (c) items.push(c);
    if (items.length >= cap) break;
  }
  return { items, followsLoaded, viewer };
}

export interface StallResult { status: number; body: Record<string, unknown> }

/** Salted-IP limiter context. Production fails closed when productionSaltMissing (SUBMIT_SALT unset). */
export interface SaltLimitCtx {
  salt: string;
  ip: string | null;
  productionSaltMissing?: boolean;
  nowMs?: number;
}

/** GO-KM-BEACON-4A: one operator with throwaway keys cannot mint unbounded stall cards. */
export const STALL_RATE = { perIpPerDay: 20, perPubkeyPerDay: 20, globalPerDay: 2000 } as const;
/** Kind 3 follow lists are a separate budget from cards, still salted-IP + pubkey + global. */
export const FOLLOWS_RATE = { perIpPerDay: 20, perPubkeyPerDay: 20, globalPerDay: 1000 } as const;

const dayLimits = (prefix: string, caps: { perIpPerDay: number; perPubkeyPerDay: number; globalPerDay: number }, ipBucket: string | null, pubkey: string, nowMs: number): Limit[] => {
  const day = utcDayOf(nowMs);
  const ttlS = 2 * 86400;
  const out: Limit[] = [];
  if (ipBucket) out.push({ k: `${prefix}:ip:${ipBucket}:${day}`, limit: caps.perIpPerDay, ttlS });
  out.push({ k: `${prefix}:pk:${pubkey}:${day}`, limit: caps.perPubkeyPerDay, ttlS });
  out.push({ k: `${prefix}:g:${day}`, limit: caps.globalPerDay, ttlS });
  return out;
};

export function stallSubmitLimits(ipBucket: string | null, pubkey: string, nowMs = Date.now()): Limit[] {
  return dayLimits("stall", STALL_RATE, ipBucket, pubkey, nowMs);
}
export function followsSubmitLimits(ipBucket: string | null, pubkey: string, nowMs = Date.now()): Limit[] {
  return dayLimits("stallf", FOLLOWS_RATE, ipBucket, pubkey, nowMs);
}

const rejected = (code: string, message: string): StallResult => ({ status: 400, body: { ok: false, status: "rejected", reason: message, error: { code, message } } });
const notConfigured = (): StallResult => ({ status: 503, body: { ok: false, status: "rejected", reason: "rate-limit salt not configured", error: { code: "not_configured", message: "rate-limit salt (SUBMIT_SALT) not configured" } } });
const rateLimited = (message: string): StallResult => ({ status: 429, body: { ok: false, status: "rejected", reason: "rate_limited", error: { code: "rate_limited", message }, retry_after_s: 86400 } });

function saltedBucket(ctx: SaltLimitCtx, nowMs: number): string | null {
  if (!ctx.ip) return null;
  return ipHash(ctx.ip, ctx.salt, nowMs) ?? "noip";
}

/** Returns a refusal, or null when the write may proceed. No stall/follow row is written on refusal. */
async function gateWrite(db: D1Database, ctx: SaltLimitCtx | undefined, limits: Limit[]): Promise<StallResult | null> {
  if (!ctx) return null;
  if (ctx.productionSaltMissing) return notConfigured();
  const nowMs = ctx.nowMs ?? Date.now();
  const hit = await takeAll(db, limits, Math.floor(nowMs / 1000));
  if (!hit) return null;
  const scope = hit.k.includes(":ip:") ? "network" : hit.k.includes(":pk:") ? "key" : "day";
  return rateLimited(scope === "network" ? `max ${hit.limit} per network per day` : scope === "key" ? `max ${hit.limit} per key per day` : `max ${hit.limit} per day`);
}

/** POST /local: one signed kind 30420, nothing else. An unsigned form post of the six fields is refused. */
export async function submitStall(db: D1Database | undefined, input: unknown, ctx?: SaltLimitCtx): Promise<StallResult> {
  if (ctx?.productionSaltMissing) return notConfigured();
  const p = parseStallEvent(input);
  if (!p.ok) return rejected(p.code, p.message);
  if (!db) return { status: 503, body: { ok: false, status: "rejected", reason: "storage is not configured", error: { code: "storage_unavailable", message: "storage is not configured" } } };
  const nowMs = ctx?.nowMs ?? Date.now();
  const gated = await gateWrite(db, ctx, stallSubmitLimits(ctx ? saltedBucket(ctx, nowMs) : null, p.value.card.pubkey, nowMs));
  if (gated) return gated;
  const outcome = await storeStallCard(db, p.value);
  return { status: 200, body: { ok: true, status: outcome, card: stallItem(p.value.card) } };
}

/** POST /local/follows: one signed kind 3. A bare list of pubkeys is refused. */
export async function submitStallFollows(db: D1Database | undefined, input: unknown, ctx?: SaltLimitCtx): Promise<StallResult> {
  if (ctx?.productionSaltMissing) return notConfigured();
  const p = parseFollowsEvent(input);
  if (!p.ok) return rejected(p.code, p.message);
  if (!db) return { status: 503, body: { ok: false, status: "rejected", reason: "storage is not configured", error: { code: "storage_unavailable", message: "storage is not configured" } } };
  const nowMs = ctx?.nowMs ?? Date.now();
  const gated = await gateWrite(db, ctx, followsSubmitLimits(ctx ? saltedBucket(ctx, nowMs) : null, p.value.pubkey, nowMs));
  if (gated) return gated;
  const outcome = await storeStallFollows(db, p.value);
  return { status: 200, body: { ok: true, status: outcome, follows: { pubkey: p.value.pubkey, created_at: p.value.created_at, count: p.value.followed.length } } };
}
