/**
 * GO-KM-OFFER: a person-posted offer on that person's own stall card. One addressable kind 30421 event, signed by the
 * author: exactly one `d` (the item slug) and exactly one `a` tag whose second value is `30420:<own pubkey>:<stall d>`.
 * Anyone may post an offer for free, only on a stall card they already stored. KlickyMart holds no keys and no funds and
 * the site never sees an nsec. `content` is a JSON object and nothing else: name, price (TEXT: it is never parsed,
 * converted or sorted by), optional note and optional link, plus (GO-KM-TAGS) one required category slug from the closed
 * shelf list and optional tags. There is no score, no rank, no tip weight and no host here, and an offer does not move a
 * card or a shop: the only order on the shelf stays "the viewer's own follows first, then newest first", and inside one
 * card the offers are newest `created_at` first (tie-break event id ascending). A category and a tag are cheap to claim,
 * so they only hide rows on /local/items: they never reorder them.
 */
import { NOSTR_KIND_OFFER, NOSTR_KIND_STALL } from "./nostr-kinds";
import { verifyNostrEvent } from "./nostr-verify";
import { fieldLink, fieldText, SLUG, type SaltLimitCtx } from "./stall";
import type { StallCard } from "./stall";
import { normalizeCategory, parseOfferTags } from "./categories";
import { takeAll, utcDayOf, type Limit } from "./ratelimit";
import { ipHash } from "./submissions";

/** The content keys an offer may carry, in display order. `note` and `link` are the optional ones. */
export const OFFER_FIELDS = ["name", "price", "note", "link"] as const;
export type OfferField = (typeof OFFER_FIELDS)[number];

/** GO-KM-TAGS: the two shelf keys. `category` is required on a new offer and is one slug from the closed list;
 *  `tags` is optional. Neither is run through `fieldText`: membership on the list and the tag split are the checks. */
export const OFFER_SHELF_FIELDS = ["category", "tags"] as const;

export const OFFER_LIMITS = {
  name: 80,
  price: 32,
  note: 140,
  link: 200,
  slug: 64,
  /** A card cap, not a rank: at most 20 distinct item slugs stored for one (pubkey, stall_d). */
  perStall: 20,
  maxBytes: 8192,
};

export interface StallOffer {
  id: string;
  pubkey: string;
  d: string;
  stall_d: string;
  name: string;
  price: string;
  note: string | null;
  link: string | null;
  /** GO-KM-TAGS: the stored category column (one closed-list slug) or null on an offer stored before the migration. */
  category: string | null;
  /** GO-KM-TAGS: the kept tag words, in first-seen order; [] when there are none. */
  tags: string[];
  created_at: number;
}

/** A validated offer plus the whole signed event we keep as raw_json. */
export interface ParsedOffer {
  offer: StallOffer;
  raw: unknown;
}

type Res<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
const fail = (code: string, message: string): Res<never> => ({ ok: false, code, message });

/** `30420:<stall-author-pubkey>:<stall-d>`; a third relay hint may follow and is ignored. */
const A_TAG = new RegExp(`^${NOSTR_KIND_STALL}:([0-9a-f]{64}):([a-z0-9-]{1,64})$`);

/** Strict parse of a signed offer: NIP-01 id + signature, kind 30421, exactly one `d`, exactly one own `a`, four keys. */
export function parseOfferEvent(input: unknown): Res<ParsedOffer> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("bad_event", "body must be a signed Nostr event JSON object");
  const ev = input as Record<string, unknown>;
  if ("nsec" in ev || "privkey" in ev || "seckey" in ev) return fail("secret_sent", "never send a secret key; sign locally and send only the signed event");
  const v = verifyNostrEvent(ev as never, NOSTR_KIND_OFFER);
  if (!v.ok) return fail(v.reason.startsWith("wrong kind") ? "bad_kind" : "bad_signature", v.reason);
  const tags = ev.tags as unknown[];
  if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) return fail("bad_tags", "tags must be arrays of strings");
  const pubkey = String(ev.pubkey).toLowerCase();

  const ds = (tags as string[][]).filter((t) => t[0] === "d");
  if (ds.length !== 1) return fail("bad_d", `need exactly one ["d","<item-slug>"] tag: 1-${OFFER_LIMITS.slug} chars of [a-z0-9-]`);
  const d = ds[0]![1];
  if (!d || !SLUG.test(d)) return fail("bad_d", `need exactly one ["d","<item-slug>"] tag: 1-${OFFER_LIMITS.slug} chars of [a-z0-9-]`);

  const as = (tags as string[][]).filter((t) => t[0] === "a");
  if (as.length !== 1) return fail("bad_a", `need exactly one ["a","30420:<own pubkey>:<stall slug>"] tag`);
  const m = as[0]![1]?.match(A_TAG);
  if (!m) return fail("bad_a", `need exactly one ["a","30420:<own pubkey>:<stall slug>"] tag`);
  if (m[1] !== pubkey) return fail("not_your_stall", "the a tag must name your own pubkey: an offer goes on your own stored stall, not someone else's");
  const stall_d = m[2]!;

  let c: unknown;
  try { c = JSON.parse(ev.content as string); } catch { return fail("bad_content", "content must be a JSON object"); }
  if (!c || typeof c !== "object" || Array.isArray(c)) return fail("bad_content", "content must be a JSON object");
  const content = c as Record<string, unknown>;
  const allowed = new Set<string>([...OFFER_FIELDS, ...OFFER_SHELF_FIELDS]);
  for (const k of Object.keys(content)) {
    if (!allowed.has(k)) return fail("unknown_key", `unknown content key "${k}"; only ${[...OFFER_FIELDS, ...OFFER_SHELF_FIELDS].join(", ")}`);
  }
  const name = fieldText(content.name, OFFER_LIMITS.name);
  if (name === null) return fail("bad_name", `name must be a string of 1-${OFFER_LIMITS.name} chars, one line, no HTML`);
  // Price is text the author signed: stored and shown as-is, never parsed, converted or sorted by.
  const price = fieldText(content.price, OFFER_LIMITS.price);
  if (price === null) return fail("bad_price", `price must be a string of 1-${OFFER_LIMITS.price} chars, one line, no HTML (text, not a number)`);
  let note: string | null = null;
  if (content.note !== undefined && content.note !== null) {
    note = fieldText(content.note, OFFER_LIMITS.note);
    if (note === null) return fail("bad_note", `note must be a string of 1-${OFFER_LIMITS.note} chars, one line, no HTML`);
  }
  const link = fieldLink(content.link);
  if (!link.ok) return fail("bad_link", `link must be an http or https URL of at most ${OFFER_LIMITS.link} chars`);
  // GO-KM-TAGS: a new offer carries one category from the closed shelf list (`A-Z` or `a-z`, stored lowercase, not
  // trimmed). Missing, null, empty and anything not on the list are bad_category: there is no default shelf.
  const category = normalizeCategory(content.category);
  if (category === null) return fail("bad_category", "category is required: one slug from the closed shelf list (antiques, ... other)");
  // Tags are optional. Only a type error is bad_tags; a token that fails the split is dropped and the offer still posts.
  const parsedTags = parseOfferTags(content.tags);
  if (!parsedTags.ok) return fail("bad_tags", "tags must be a string of words, an array of strings, or omitted");
  return {
    ok: true,
    value: {
      offer: {
        id: String(ev.id).toLowerCase(),
        pubkey,
        d,
        stall_d,
        name,
        price,
        note,
        link: link.value,
        category,
        tags: parsedTags.tags,
        created_at: ev.created_at as number,
      },
      raw: input,
    },
  };
}

export type StoreOutcome = "stored" | "duplicate" | "kept";
export type OfferStoreResult = { ok: true; outcome: StoreOutcome } | { ok: false; code: string; message: string };

/** The card cap: at most OFFER_LIMITS.perStall distinct item slugs for one (pubkey, stall_d). A slug already stored on
 *  that stall may be replaced; a 21st new slug is refused. `extraSlugs` carries the slugs an ingest batch already accepted
 *  for this stall in this pass, so a batch is capped exactly like a series of posts. */
async function capHit(db: D1Database, o: StallOffer, extraSlugs: string[] = []): Promise<boolean> {
  const { results } = await db.prepare("SELECT d FROM stall_offers WHERE pubkey = ? AND stall_d = ?").bind(o.pubkey, o.stall_d).all<{ d: string }>();
  const slugs = new Set((results ?? []).map((r) => r.d));
  for (const s of extraSlugs) slugs.add(s);
  slugs.delete(o.d); // replacing a slug already on this stall is allowed
  return slugs.size >= OFFER_LIMITS.perStall;
}

/** Store one validated offer. The stall card (pubkey, stall_d) must already be stored, and it is the signer's own.
 *  Same replace rule as storeStallCard: higher created_at replaces (and updates stall_d), equal keeps the stored id,
 *  lower does not replace, the same event id is idempotent. Never writes site_records. */
export async function storeStallOffer(db: D1Database, parsed: ParsedOffer, opts: { batchSlugs?: string[] } = {}): Promise<OfferStoreResult> {
  const o = parsed.offer;
  const stall = await db.prepare("SELECT 1 AS ok FROM stall_cards WHERE pubkey = ? AND d = ?").bind(o.pubkey, o.stall_d).first<{ ok: number }>();
  if (!stall) return { ok: false, code: "stall_missing", message: "no stored stall card for that pubkey and stall slug; post the stall card first" };
  const prev = await db.prepare("SELECT id, created_at, stall_d FROM stall_offers WHERE pubkey = ? AND d = ?")
    .bind(o.pubkey, o.d).first<{ id: string; created_at: number; stall_d: string }>();
  if (prev && prev.id === o.id) return { ok: true, outcome: "duplicate" };
  if (prev && o.created_at <= prev.created_at) return { ok: true, outcome: "kept" };
  if (await capHit(db, o, opts.batchSlugs)) {
    return { ok: false, code: "offer_cap", message: `at most ${OFFER_LIMITS.perStall} item slugs per stall card; this would be one more` };
  }
  const raw = JSON.stringify(parsed.raw);
  // GO-KM-TAGS: both columns are written on insert and on replace, so a replace updates the category and the tags with
  // the new signed content. `tags` is the JSON array of kept words, or null when there are none.
  const tagsJson = o.tags.length ? JSON.stringify(o.tags) : null;
  if (!prev) {
    await db.prepare("INSERT OR IGNORE INTO stall_offers (pubkey, d, stall_d, id, created_at, raw_json, category, tags) VALUES (?,?,?,?,?,?,?,?)")
      .bind(o.pubkey, o.d, o.stall_d, o.id, o.created_at, raw, o.category, tagsJson).run();
    return { ok: true, outcome: "stored" };
  }
  await db.prepare("UPDATE stall_offers SET stall_d = ?, id = ?, created_at = ?, raw_json = ?, category = ?, tags = ? WHERE pubkey = ? AND d = ? AND created_at < ?")
    .bind(o.stall_d, o.id, o.created_at, raw, o.category, tagsJson, o.pubkey, o.d, o.created_at).run();
  return { ok: true, outcome: "stored" };
}

/** The public offer shape. No score, no rank, no tip, no paid, no host: an offer is not a trust step. */
export function offerItem(o: StallOffer): Record<string, unknown> {
  // GO-KM-TAGS: `category` and `tags` are at the end; an offer stored before the migration sends null and [].
  return { id: o.id, pubkey: o.pubkey, d: o.d, stall_d: o.stall_d, name: o.name, price: o.price, note: o.note, link: o.link, created_at: o.created_at, category: o.category, tags: o.tags };
}

interface Row { pubkey: string; d: string; stall_d: string; id: string; created_at: number; raw_json: string; category: string | null; tags: string | null }

/** The four fields of a stored offer, read straight out of the signed event we kept. GO-KM-TAGS: the category and the
 *  tags are the stored columns, so an offer stored before the migration is still an offer (category null, tags []).
 *  `parseOfferEvent` is never run on the way out: a stored row with no category is not dropped. */
function offerFromRow(r: Row): StallOffer | null {
  let content: Record<string, unknown>;
  try {
    const ev = JSON.parse(r.raw_json) as { content?: unknown };
    const c = JSON.parse(String(ev.content));
    if (!c || typeof c !== "object" || Array.isArray(c)) return null;
    content = c as Record<string, unknown>;
  } catch { return null; }
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  let tags: string[] = [];
  if (typeof r.tags === "string" && r.tags) {
    try {
      const a = JSON.parse(r.tags) as unknown;
      if (Array.isArray(a)) tags = a.filter((x): x is string => typeof x === "string");
    } catch { /* a malformed stored list is no tags, never a dropped offer */ }
  }
  return {
    id: r.id, pubkey: r.pubkey, d: r.d, stall_d: r.stall_d,
    name: text(content.name), price: text(content.price),
    note: typeof content.note === "string" && content.note ? content.note : null,
    link: typeof content.link === "string" && content.link ? content.link : null,
    created_at: r.created_at,
    // GO-KM-TAGS: the stored columns come at the end, so the offer object nested on a /local.json card gains
    // `category` and `tags` there. Old offers send null and [].
    category: typeof r.category === "string" && r.category ? r.category : null,
    tags,
  };
}

/** A card's offers key: one stall card is (pubkey, d). */
export const cardKey = (pubkey: string, d: string): string => `${pubkey}|${d}`;

/** Every stored offer for the cards on this page, newest created_at first (tie-break event id ascending) per card.
 *  One bound parameter, the same json_each shape listStallCards uses for a follow band: no IN (?,?,...). A failed offer
 *  query keeps the cards and gives them `offers: []`; it never empties the wall. */
export async function offersForCards(db: D1Database | undefined, cards: StallCard[]): Promise<Map<string, StallOffer[]>> {
  const out = new Map<string, StallOffer[]>();
  if (!db || !cards.length) return out;
  const seen = new Set<string>();
  const pairs: string[][] = [];
  for (const c of cards) {
    const k = cardKey(c.pubkey, c.d);
    if (seen.has(k)) continue;
    seen.add(k);
    pairs.push([c.pubkey, c.d]);
  }
  try {
    const sql = `SELECT o.pubkey, o.d, o.stall_d, o.id, o.created_at, o.raw_json, o.category, o.tags FROM stall_offers o
      JOIN json_each(?) j ON o.pubkey = json_extract(j.value, '$[0]') AND o.stall_d = json_extract(j.value, '$[1]')
      ORDER BY o.created_at DESC, o.id ASC`;
    const { results } = await db.prepare(sql).bind(JSON.stringify(pairs)).all<Row>();
    for (const r of results ?? []) {
      const o = offerFromRow(r);
      if (!o) continue;
      const k = cardKey(o.pubkey, o.stall_d);
      const list = out.get(k);
      if (list) list.push(o);
      else out.set(k, [o]);
    }
  } catch {
    return new Map(); // the cards stay, each with offers: []
  }
  return out;
}

export interface OfferResult { status: number; body: Record<string, unknown> }

/** GO-KM-BEACON-4A: closes the throwaway-key / new-stall bypass of the 20-offer card cap. */
export const OFFER_RATE = { perIpPerDay: 60, perPubkeyPerDay: 50, globalPerDay: 2000 } as const;

export function offerSubmitLimits(ipBucket: string | null, pubkey: string, nowMs = Date.now()): Limit[] {
  const day = utcDayOf(nowMs);
  const ttlS = 2 * 86400;
  const out: Limit[] = [];
  if (ipBucket) out.push({ k: `offer:ip:${ipBucket}:${day}`, limit: OFFER_RATE.perIpPerDay, ttlS });
  out.push({ k: `offer:pk:${pubkey}:${day}`, limit: OFFER_RATE.perPubkeyPerDay, ttlS });
  out.push({ k: `offer:g:${day}`, limit: OFFER_RATE.globalPerDay, ttlS });
  return out;
}

const rejected = (code: string, message: string): OfferResult => ({ status: 400, body: { ok: false, status: "rejected", reason: message, error: { code, message } } });
const notConfigured = (): OfferResult => ({ status: 503, body: { ok: false, status: "rejected", reason: "rate-limit salt not configured", error: { code: "not_configured", message: "rate-limit salt (SUBMIT_SALT) not configured" } } });

/** POST /local/offer: one signed kind 30421 on the signer's own stored stall, nothing else. The four fields (plus the
 *  category and the tags) are never accepted as an unsigned form post. */
export async function submitOffer(db: D1Database | undefined, input: unknown, ctx?: SaltLimitCtx): Promise<OfferResult> {
  if (ctx?.productionSaltMissing) return notConfigured();
  const p = parseOfferEvent(input);
  if (!p.ok) return rejected(p.code, p.message);
  if (!db) return { status: 503, body: { ok: false, status: "rejected", reason: "storage is not configured", error: { code: "storage_unavailable", message: "storage is not configured" } } };
  if (ctx) {
    const nowMs = ctx.nowMs ?? Date.now();
    const bucket = ctx.ip ? (ipHash(ctx.ip, ctx.salt, nowMs) ?? "noip") : null;
    const hit = await takeAll(db, offerSubmitLimits(bucket, p.value.offer.pubkey, nowMs), Math.floor(nowMs / 1000));
    if (hit) {
      const scope = hit.k.includes(":ip:") ? "network" : hit.k.includes(":pk:") ? "key" : "day";
      const message = scope === "network" ? `max ${hit.limit} per network per day` : scope === "key" ? `max ${hit.limit} per key per day` : `max ${hit.limit} per day`;
      return { status: 429, body: { ok: false, status: "rejected", reason: "rate_limited", error: { code: "rate_limited", message }, retry_after_s: 86400 } };
    }
  }
  const r = await storeStallOffer(db, p.value);
  if (!r.ok) return rejected(r.code, r.message);
  return { status: 200, body: { ok: true, status: r.outcome, offer: offerItem(p.value.offer) } };
}
