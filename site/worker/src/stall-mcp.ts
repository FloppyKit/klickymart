/**
 * GO-KM-STALL-ERGONOMICS-1: stateless stall/offer builders and the three D1 tools agents call.
 * KlickyMart never asks for, stores, logs, or embeds an nsec, xprv, or WIF. Draft handoff is a URL fragment only.
 */
import { CATEGORIES, normalizeCategory, parseOfferTags } from "./categories";
import { COUNTRIES, METROS, areaPick, normalizeCountry, normalizeMetro } from "./areas";
import { itemFilter, listLocalItems } from "./items";
import { cardKey, OFFER_LIMITS, offersForCards, offerItem, parseOfferEvent, submitOffer } from "./offer";
import {
  fieldLink, fieldText, HEX64, listStallCards, parseStallEvent, SLUG, stallItem, STALL_LIMITS, submitStall,
  type SaltLimitCtx,
} from "./stall";

/** Same sentence as LOCAL_WALL. Duplicated here so this module does not import the page renderer (that file imports MCP). */
export const LOCAL_SHELF_WALL = "Agents can find these. A person has to show up to finish.";

const RELAY_NOTE = "Also publish this signed event to wss://relay.klickymart.com for Nostr portability.";
const PRIMARY_RELAY = "wss://relay.klickymart.com";
const BACKUP_RELAYS = ["wss://nos.lol", "wss://relay.primal.net"];
const LISTS_HINT = "Call list_local_stalls({ include_lists: true }) for the closed country, US metro, and category slugs.";

/** Hard-reject. nsec is case-insensitive; xprv is the exact prefix the GO names. */
export const SECRET_NSEC = /nsec1[02-9ac-hj-np-z]{20,}/i;
export const SECRET_XPRV = /xprv[1-9A-HJ-NP-Za-km-z]{20,}/;

export function containsSecret(v: unknown): boolean {
  let s: string;
  try {
    s = typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    return true;
  }
  if (typeof s !== "string") return true;
  return SECRET_NSEC.test(s) || SECRET_XPRV.test(s);
}

/** NFKD, strip diacritics, lowercase, collapse non [a-z0-9] to "-", trim, cap 64. Empty becomes "stall". */
export function slugifyName(name: string): string {
  const ascii = name.normalize("NFKD").replace(/\p{M}/gu, "");
  let s = ascii.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (s.length > 64) s = s.slice(0, 64).replace(/-+$/g, "");
  return s || "stall";
}

function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function draftUrls(origin: string, payload: Record<string, unknown>): { human_sign_urls?: { local: string; client: string }; note?: string } {
  const frag = `#draft=${b64url(JSON.stringify(payload))}`;
  if (frag.length > 2048) return { note: "human_sign_urls omitted: #draft= fragment would exceed 2048 characters" };
  return {
    human_sign_urls: {
      local: `${origin}/local${frag}`,
      client: `${origin}/client/${frag}`,
    },
  };
}

type ToolBody = Record<string, unknown>;
export type ToolOut = { isError: boolean; body: ToolBody };

const rejected = (code: string, message: string, extra: ToolBody = {}): ToolOut => ({
  isError: true,
  body: { ok: false, status: "rejected", error: { code, message, ...extra } },
});

function secretRejected(): ToolOut {
  return rejected("secret_sent", "never send a secret key; nsec and xprv are refused. Sign locally and send only a signed public event, or hand a person a #draft= link.");
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

function unixTime(v: unknown): number | null {
  if (v === undefined || v === null) return Math.floor(Date.now() / 1000);
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return null;
  return v;
}

function optionalPubkey(v: unknown): { ok: true; value: string | null } | { ok: false } {
  if (v === undefined || v === null || v === "") return { ok: true, value: null };
  if (typeof v !== "string" || !HEX64.test(v.trim().toLowerCase())) return { ok: false };
  return { ok: true, value: v.trim().toLowerCase() };
}

function optionalSlug(v: unknown, fallbackName: string): { ok: true; value: string } | { ok: false; message: string } {
  if (v === undefined || v === null || v === "") return { ok: true, value: slugifyName(fallbackName) };
  if (typeof v !== "string") return { ok: false, message: "d must be a slug of [a-z0-9-]{1,64}, or omitted to derive one from the name" };
  const slug = v.trim().toLowerCase();
  if (!SLUG.test(slug)) return { ok: false, message: "d must be 1-64 chars of [a-z0-9-], or omitted to derive one from the name" };
  return { ok: true, value: slug };
}

/** Up to 5 closest closed-list slugs: prefix, then substring, then a shared 4-char stem. */
export function suggestCategories(raw: string): string[] {
  const q = raw.toLowerCase();
  const compact = q.replace(/[^a-z0-9]+/g, "");
  const hits: { slug: string; score: number }[] = [];
  for (const [slug] of CATEGORIES) {
    const flat = slug.replace(/-/g, "");
    let score = 0;
    if (slug === q) score = 100;
    else if (slug.startsWith(q) || (compact.length > 0 && (slug.startsWith(compact) || compact.startsWith(slug) || compact.startsWith(flat)))) score = 80;
    else if (compact.length > 0 && (slug.includes(compact) || compact.includes(slug) || flat.includes(compact) || compact.includes(flat))) score = 50;
    else if (compact.length >= 3 && flat.slice(0, 4) === compact.slice(0, 4)) score = 30;
    if (score) hits.push({ slug, score });
  }
  hits.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
  return hits.slice(0, 5).map((h) => h.slug);
}

function publishBlock(origin: string, mirrorPath: string, kind: number, tool: string): ToolBody {
  return {
    primary_relay: PRIMARY_RELAY,
    backup_relays: BACKUP_RELAYS,
    mirror_endpoint: `${origin}${mirrorPath}`,
    mirror_body_shape: `{"event": <signed kind ${kind}>}`,
    mcp_submit_tool: tool,
  };
}

function validLists(): ToolBody {
  return {
    countries: COUNTRIES.map(([code, name]) => ({ code, name })),
    us_metros: METROS.map(([slug, label]) => ({ slug, label })),
    categories: CATEGORIES.map(([slug, label]) => ({ slug, label })),
  };
}

export function buildStallEvent(args: unknown, origin: string): ToolOut {
  if (containsSecret(args)) return secretRejected();
  const a = asRecord(args);
  if (!a) return rejected("bad_args", "arguments must be an object");
  const created_at = unixTime(a.created_at);
  if (created_at === null) return rejected("bad_created_at", "created_at must be a unix integer, or omitted");
  const pk = optionalPubkey(a.pubkey);
  if (!pk.ok) return rejected("bad_pubkey", "pubkey must be 64 hex characters, or omitted");
  const name = fieldText(a.name, STALL_LIMITS.name);
  if (name === null) return rejected("bad_name", `name must be a string of 1-${STALL_LIMITS.name} chars, one line, no HTML`);
  const offer = fieldText(a.offer, STALL_LIMITS.offer);
  if (offer === null) return rejected("bad_offer", `offer must be a string of 1-${STALL_LIMITS.offer} chars, one line, no HTML`);
  const place = fieldText(a.place, STALL_LIMITS.place);
  if (place === null) return rejected("bad_place", `place must be a string of 1-${STALL_LIMITS.place} chars, one line, no HTML`);
  const when = fieldText(a.when, STALL_LIMITS.when);
  if (when === null) return rejected("bad_when", `when must be a string of 1-${STALL_LIMITS.when} chars, one line, no HTML`);
  const pay = fieldText(a.pay, STALL_LIMITS.pay);
  if (pay === null) return rejected("bad_pay", `pay must be a string of 1-${STALL_LIMITS.pay} chars, one line, no HTML`);
  const link = fieldLink(a.link);
  if (!link.ok) return rejected("bad_link", `link must be an http or https URL of at most ${STALL_LIMITS.link} chars, or omitted`);
  const country = normalizeCountry(a.country);
  if (country === null) return rejected("bad_country", `country must be one ISO 3166-1 alpha-2 code from the closed list (gb, not uk). ${LISTS_HINT}`, { hint: LISTS_HINT });
  let metro: string | null = null;
  if (a.metro !== undefined && a.metro !== null && a.metro !== "") {
    metro = normalizeMetro(a.metro);
    if (metro === null) return rejected("bad_metro", `metro must be one slug from the closed US metro list, or omitted. ${LISTS_HINT}`, { hint: LISTS_HINT });
    if (country !== "us") return rejected("bad_metro", `metro is only allowed when country is us. ${LISTS_HINT}`, { hint: LISTS_HINT });
  }
  const slug = optionalSlug(a.d, name);
  if (!slug.ok) return rejected("bad_d", slug.message);
  const content: Record<string, string> = { name, offer, place, when, pay, country };
  if (metro) content.metro = metro;
  if (link.value) content.link = link.value;
  const unsigned: ToolBody = { kind: 30420, created_at, tags: [["d", slug.value]], content: JSON.stringify(content) };
  if (pk.value) unsigned.pubkey = pk.value;
  const handoff: Record<string, unknown> = { v: 1, type: "stall", d: slug.value, name, offer, place, when, pay, country };
  if (metro) handoff.metro = metro;
  if (link.value) handoff.link = link.value;
  const urls = draftUrls(origin, handoff);
  return {
    isError: false,
    body: {
      ok: true,
      slug: slug.value,
      unsigned_event: unsigned,
      publish: publishBlock(origin, "/local", 30420, "submit_stall"),
      ...urls,
      checklist: [
        "Sign the unsigned event locally, or hand a person human_sign_urls (the #draft= fragment only; never put the draft in a query string).",
        `Publish the signed kind 30420 to ${PRIMARY_RELAY} (backups: ${BACKUP_RELAYS.join(", ")}).`,
        `Call submit_stall, or POST {"event": <signed kind 30420>} to ${origin}/local. Loading #draft= never auto-signs or auto-submits.`,
      ],
    },
  };
}

export function buildOfferEvent(args: unknown, origin: string): ToolOut {
  if (containsSecret(args)) return secretRejected();
  const a = asRecord(args);
  if (!a) return rejected("bad_args", "arguments must be an object");
  const created_at = unixTime(a.created_at);
  if (created_at === null) return rejected("bad_created_at", "created_at must be a unix integer, or omitted");
  const pk = optionalPubkey(a.pubkey);
  if (!pk.ok) return rejected("bad_pubkey", "pubkey must be 64 hex characters, or omitted (the a tag then uses a placeholder you replace before signing)");
  if (typeof a.stall_d !== "string" || !SLUG.test(a.stall_d.trim().toLowerCase())) {
    return rejected("bad_stall_d", "stall_d must be the stall slug: 1-64 chars of [a-z0-9-]");
  }
  const stall_d = a.stall_d.trim().toLowerCase();
  const name = fieldText(a.name, OFFER_LIMITS.name);
  if (name === null) return rejected("bad_name", `name must be a string of 1-${OFFER_LIMITS.name} chars, one line, no HTML`);
  const price = fieldText(a.price, OFFER_LIMITS.price);
  if (price === null) return rejected("bad_price", `price must be text of 1-${OFFER_LIMITS.price} chars, one line, no HTML (not a number, and never a sort key)`);
  const category = normalizeCategory(a.category);
  if (category === null) {
    const shown = typeof a.category === "string" ? a.category : "";
    const suggestions = suggestCategories(shown);
    return rejected("bad_category", `category must be one slug from the closed shelf list. ${LISTS_HINT}`, { suggestions, hint: LISTS_HINT });
  }
  const parsedTags = parseOfferTags(a.tags);
  if (!parsedTags.ok) return rejected("bad_tags", "tags must be a string of words, an array of strings, or omitted");
  let note: string | null = null;
  if (a.note !== undefined && a.note !== null && a.note !== "") {
    note = fieldText(a.note, OFFER_LIMITS.note);
    if (note === null) return rejected("bad_note", `note must be a string of 1-${OFFER_LIMITS.note} chars, one line, no HTML, or omitted`);
  }
  const link = fieldLink(a.link);
  if (!link.ok) return rejected("bad_link", `link must be an http or https URL of at most ${OFFER_LIMITS.link} chars, or omitted`);
  const slug = optionalSlug(a.d, name);
  if (!slug.ok) return rejected("bad_d", slug.message);
  const content: Record<string, unknown> = { name, price, category };
  if (parsedTags.tags.length) content.tags = parsedTags.tags;
  if (note) content.note = note;
  if (link.value) content.link = link.value;
  const aTag = `30420:${pk.value ?? "<YOUR_64_HEX_PUBKEY>"}:${stall_d}`;
  const unsigned: ToolBody = {
    kind: 30421,
    created_at,
    tags: [["d", slug.value], ["a", aTag]],
    content: JSON.stringify(content),
  };
  if (pk.value) unsigned.pubkey = pk.value;
  const handoff: Record<string, unknown> = { v: 1, type: "offer", stall: stall_d, item: slug.value, name, category, price };
  if (parsedTags.tags.length) handoff.tags = parsedTags.tags;
  if (note) handoff.note = note;
  if (link.value) handoff.link = link.value;
  const urls = draftUrls(origin, handoff);
  return {
    isError: false,
    body: {
      ok: true,
      slug: slug.value,
      needs_pubkey_in_a_tag: pk.value === null,
      unsigned_event: unsigned,
      publish: publishBlock(origin, "/local/offer", 30421, "submit_offer"),
      ...urls,
      checklist: [
        "Sign the unsigned event locally (replace <YOUR_64_HEX_PUBKEY> in the a tag if you omitted pubkey), or hand a person human_sign_urls. Never put the draft in a query string.",
        `Publish the signed kind 30421 to ${PRIMARY_RELAY} (backups: ${BACKUP_RELAYS.join(", ")}).`,
        `Call submit_offer, or POST {"event": <signed kind 30421>} to ${origin}/local/offer. Loading #draft= never auto-signs or auto-submits.`,
      ],
    },
  };
}

function eventGate(args: unknown, maxBytes: number): { ok: true; event: unknown; dry: boolean } | { ok: false; out: ToolOut } {
  if (containsSecret(args)) return { ok: false, out: secretRejected() };
  const a = asRecord(args);
  if (!a) return { ok: false, out: rejected("bad_args", "arguments must be an object") };
  if (!a.event || typeof a.event !== "object" || Array.isArray(a.event)) return { ok: false, out: rejected("bad_event", "event must be a signed Nostr event JSON object") };
  let serialized = "";
  try { serialized = JSON.stringify(a.event); } catch { return { ok: false, out: rejected("bad_event", "event must be JSON-serializable") }; }
  if (serialized.length > maxBytes) return { ok: false, out: rejected("too_large", `event serializes to more than ${maxBytes} bytes`) };
  if (containsSecret(serialized)) return { ok: false, out: secretRejected() };
  return { ok: true, event: a.event, dry: a.dry_run === true };
}

export async function submitStallTool(db: D1Database | undefined, args: unknown, origin: string, ctx?: SaltLimitCtx): Promise<ToolOut> {
  const g = eventGate(args, STALL_LIMITS.maxBytes);
  if (!g.ok) return g.out;
  if (g.dry) {
    const p = parseStallEvent(g.event);
    if (!p.ok) return rejected(p.code, p.message);
    return { isError: false, body: { ok: true, status: "valid_dry_run", card: stallItem(p.value.card) } };
  }
  const r = await submitStall(db, g.event, ctx);
  return { isError: r.status >= 400, body: { ...r.body, url: `${origin}/local`, relay_note: RELAY_NOTE } };
}

export async function submitOfferTool(db: D1Database | undefined, args: unknown, origin: string, ctx?: SaltLimitCtx): Promise<ToolOut> {
  const g = eventGate(args, OFFER_LIMITS.maxBytes);
  if (!g.ok) return g.out;
  if (g.dry) {
    const p = parseOfferEvent(g.event);
    if (!p.ok) return rejected(p.code, p.message);
    return { isError: false, body: { ok: true, status: "valid_dry_run", offer: offerItem(p.value.offer) } };
  }
  const r = await submitOffer(db, g.event, ctx);
  return { isError: r.status >= 400, body: { ...r.body, url: `${origin}/local/items`, relay_note: RELAY_NOTE } };
}

export async function listLocalStallsTool(db: D1Database | undefined, args: unknown): Promise<ToolOut> {
  if (containsSecret(args)) return secretRejected();
  const a = asRecord(args) ?? {};
  const country = a.country === undefined || a.country === null ? null : String(a.country);
  const metro = a.metro === undefined || a.metro === null ? null : String(a.metro);
  const category = a.category === undefined || a.category === null ? null : String(a.category);
  const tagValues: string[] = [];
  if (Array.isArray(a.tags)) {
    for (const t of a.tags) if (typeof t === "string" && t) tagValues.push(t);
  } else if (typeof a.tags === "string" && a.tags) tagValues.push(a.tags);
  const viewer = a.viewer === undefined || a.viewer === null ? null : String(a.viewer);
  const useItems = (category !== null && category !== "") || tagValues.length > 0;
  const lists = a.include_lists === true ? { valid_lists: validLists() } : {};
  if (useItems) {
    const sp = new URLSearchParams();
    if (country) sp.set("country", country);
    if (metro) sp.set("metro", metro);
    if (category) sp.set("category", category);
    for (const t of tagValues) sp.append("tag", t);
    const filter = itemFilter(sp);
    const list = await listLocalItems(db, viewer, filter);
    return {
      isError: false,
      body: {
        ok: true,
        shelf: "local-items",
        items: list.items,
        wall: LOCAL_SHELF_WALL,
        filter,
        follows_loaded: list.followsLoaded,
        viewer: list.viewer,
        ...lists,
      },
    };
  }
  const area = areaPick(country, metro);
  const list = await listStallCards(db, viewer, area);
  const offers = await offersForCards(db, list.items);
  return {
    isError: false,
    body: {
      ok: true,
      shelf: "local",
      items: list.items.map((c) => stallItem(c, (offers.get(cardKey(c.pubkey, c.d)) ?? []).map((o) => offerItem(o)))),
      wall: LOCAL_SHELF_WALL,
      filter: { country: area.country, metro: area.metro },
      follows_loaded: list.followsLoaded,
      viewer: list.viewer,
      ...lists,
    },
  };
}

export async function handleLocalMcpTool(name: string, args: unknown, deps: { db?: D1Database; origin: string; salt?: string; ip?: string | null; productionSaltMissing?: boolean }): Promise<ToolOut | null> {
  const ctx: SaltLimitCtx | undefined = deps.salt !== undefined || deps.productionSaltMissing
    ? { salt: deps.salt ?? "", ip: deps.ip ?? null, productionSaltMissing: deps.productionSaltMissing }
    : undefined;
  if (name === "build_stall_event") return buildStallEvent(args, deps.origin);
  if (name === "build_offer_event") return buildOfferEvent(args, deps.origin);
  if (name === "submit_stall") return submitStallTool(deps.db, args, deps.origin, ctx);
  if (name === "submit_offer") return submitOfferTool(deps.db, args, deps.origin, ctx);
  if (name === "list_local_stalls") return listLocalStallsTool(deps.db, args);
  return null;
}
