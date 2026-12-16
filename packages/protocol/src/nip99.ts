/** Optional NIP-99 (kind 30402) classified listing interop bridge.
 *  Zero Cloudflare / platform dependencies. Never alters ranking or loads external images. */

import { NOSTR_KIND_NIP99_LISTING } from "./kinds.js";
import { verifyNostrEvent, type NostrEvent, type ParseResult } from "./verify.js";

const CTRL_RE = /[\r\n\x00-\x1f\u007f]/;
const PRICE_NUM_RE = /^\d+(?:\.\d{1,8})?$/;
const CURRENCY_RE = /^[A-Z]{3,5}$/;
const FREQ_RE = /^[a-z0-9_-]{1,24}$/i;
const SAFE_HTTPS_RE = /^https:\/\/[^\s<>"'\x00-\x1f]{1,200}$/i;

export interface ParsedNip99Listing {
  id: string;
  pubkey: string;
  created_at: number;
  d: string;
  title: string;
  summary: string | null;
  price_amount: string | null;
  price_currency: string | null;
  price_frequency: string | null;
  price_display: string | null;
  location: string | null;
  status: "active" | "sold";
  tags: string[];
  content: string;
}

export interface BridgedNip99Offer {
  source: "nip99";
  id: string;
  pubkey: string;
  created_at: number;
  d: string;
  name: string;
  price: string;
  note: string | null;
  location: string | null;
  status: "active" | "sold";
  category: string;
  tags: string[];
}

export interface Nip99ExportInput {
  d: string;
  name: string;
  price: string;
  note?: string | null;
  link?: string | null;
  category: string;
  tags?: readonly string[];
  location?: string | null;
  created_at?: number;
}

export interface UnsignedNip99Event {
  kind: typeof NOSTR_KIND_NIP99_LISTING;
  created_at: number;
  tags: string[][];
  content: string;
}

function cleanLine(raw: unknown, max: number): string | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s) return null;
  if (s.length > max || CTRL_RE.test(s)) return undefined;
  return s;
}

function firstTag(tags: readonly (readonly string[])[], name: string): readonly string[] | undefined {
  return tags.find((t) => t[0] === name);
}

/** Verify and parse a NIP-99 kind-30402 classified listing. Ignores image tags by design. */
export function parseNip99ListingEvent(ev: unknown): ParseResult<ParsedNip99Listing> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_NIP99_LISTING);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;

  const dTags = e.tags.filter((t) => t[0] === "d" && typeof t[1] === "string").map((t) => t[1]!.trim());
  if (dTags.length !== 1) return { ok: false, code: "bad_d", message: "30402 requires exactly one d tag" };
  const d = cleanLine(dTags[0], 128);
  if (!d) return { ok: false, code: "bad_d", message: "invalid 30402 d tag" };

  const titleTag = firstTag(e.tags, "title");
  const title = cleanLine(titleTag?.[1], 120);
  if (!title) return { ok: false, code: "bad_title", message: "30402 requires a valid title tag" };

  const summary = cleanLine(firstTag(e.tags, "summary")?.[1] ?? null, 240);
  const location = cleanLine(firstTag(e.tags, "location")?.[1] ?? null, 80);
  if (summary === undefined || location === undefined) {
    return { ok: false, code: "bad_tags", message: "invalid summary or location tag" };
  }

  const rawStatus = firstTag(e.tags, "status")?.[1];
  let status: "active" | "sold" = "active";
  if (rawStatus !== undefined) {
    const norm = rawStatus.trim().toLowerCase();
    if (norm === "active" || norm === "sold") status = norm;
    else return { ok: false, code: "bad_status", message: "30402 status must be active or sold" };
  }

  let priceAmount: string | null = null;
  let priceCurrency: string | null = null;
  let priceFrequency: string | null = null;
  let priceDisplay: string | null = null;
  const priceTag = firstTag(e.tags, "price");
  if (priceTag && priceTag.length >= 2) {
    const amt = (priceTag[1] ?? "").trim();
    const cur = (priceTag[2] ?? "").trim().toUpperCase();
    const freq = (priceTag[3] ?? "").trim().toLowerCase();
    if (!PRICE_NUM_RE.test(amt)) {
      return { ok: false, code: "bad_price", message: "30402 price amount must be a non-negative decimal" };
    }
    if (cur && !CURRENCY_RE.test(cur)) {
      return { ok: false, code: "bad_price", message: "30402 price currency must be 3-5 uppercase letters" };
    }
    if (freq && !FREQ_RE.test(freq)) {
      return { ok: false, code: "bad_price", message: "30402 price frequency is invalid" };
    }
    priceAmount = amt;
    priceCurrency = cur || null;
    priceFrequency = freq || null;
    priceDisplay = [amt, cur || null, freq ? `/ ${freq}` : null].filter(Boolean).join(" ");
  }

  if (e.content.length > 4000) {
    return { ok: false, code: "too_large", message: "30402 content exceeds 4000 bytes" };
  }

  const tags: string[] = [];
  for (const t of e.tags) {
    if (t[0] !== "t" || typeof t[1] !== "string") continue;
    const norm = t[1].trim().toLowerCase();
    if (norm.length >= 2 && norm.length <= 32 && !CTRL_RE.test(norm) && !tags.includes(norm)) {
      tags.push(norm);
    }
    if (tags.length >= 20) break;
  }

  return {
    ok: true,
    value: {
      id: e.id,
      pubkey: e.pubkey,
      created_at: e.created_at,
      d,
      title,
      summary,
      price_amount: priceAmount,
      price_currency: priceCurrency,
      price_frequency: priceFrequency,
      price_display: priceDisplay,
      location,
      status,
      tags,
      content: e.content.trim(),
    },
  };
}

/** Map a verified NIP-99 listing onto a read-only KlickyMart shelf item (never a rank boost). */
export function nip99ToOfferView(
  listing: ParsedNip99Listing,
  validCategories?: ReadonlySet<string>,
): BridgedNip99Offer {
  let category = "other";
  if (validCategories) {
    const matched = listing.tags.find((t) => validCategories.has(t));
    if (matched) category = matched;
  }
  const noteSource = listing.summary ?? (listing.content ? listing.content.split(/\r?\n/)[0]?.trim() ?? null : null);
  const note = noteSource ? noteSource.slice(0, 140) : null;
  return {
    source: "nip99",
    id: listing.id,
    pubkey: listing.pubkey,
    created_at: listing.created_at,
    d: listing.d,
    name: listing.title,
    price: listing.price_display ?? "see listing",
    note,
    location: listing.location,
    status: listing.status,
    category,
    tags: listing.tags,
  };
}

/** Best-effort parser from KlickyMart human price string into NIP-99 [amount, currency]. */
export function parsePriceForNip99(raw: string): [string, string] | null {
  const s = raw.trim();
  if (!s || CTRL_RE.test(s)) return null;
  const usdPrefix = s.match(/^\$\s*([0-9][0-9,]*(?:\.[0-9]{1,8})?)$/);
  if (usdPrefix) {
    const num = usdPrefix[1]!.replaceAll(",", "");
    if (PRICE_NUM_RE.test(num)) return [num, "USD"];
  }
  const suffix = s.match(/^([0-9][0-9,]*(?:\.[0-9]{1,8})?)\s*([a-zA-Z]{3,5})$/);
  if (suffix) {
    const num = suffix[1]!.replaceAll(",", "");
    const cur = suffix[2]!.toUpperCase();
    const normCur = cur === "SAT" ? "SATS" : cur;
    if (PRICE_NUM_RE.test(num) && CURRENCY_RE.test(normCur)) return [num, normCur];
  }
  return null;
}

/** Build an unsigned NIP-99 (kind 30402) export event from a KlickyMart 30421 offer.
 *  Never emits image tags; validates any https link before placing it in content. */
export function offerToNip99Template(
  offer: Nip99ExportInput,
  nowS = Math.floor(Date.now() / 1000),
): UnsignedNip99Event {
  const d = cleanLine(offer.d.toLowerCase(), 128);
  const title = cleanLine(offer.name, 120);
  const category = cleanLine(offer.category.toLowerCase(), 32);
  if (!d || !title || !category) throw new Error("NIP-99 export requires valid d, name, and category");
  const note = cleanLine(offer.note ?? null, 240);
  if (note === undefined) throw new Error("NIP-99 export note is invalid");
  const location = cleanLine(offer.location ?? null, 80);
  if (location === undefined) throw new Error("NIP-99 export location is invalid");

  const createdAt = offer.created_at ?? nowS;
  const tags: string[][] = [
    ["d", d],
    ["title", title],
    ["published_at", String(createdAt)],
    ["status", "active"],
  ];
  if (note) tags.push(["summary", note]);

  const parsedPrice = parsePriceForNip99(offer.price);
  if (parsedPrice) tags.push(["price", parsedPrice[0], parsedPrice[1]]);
  if (location) tags.push(["location", location]);

  const tagSet = new Set<string>([category, "klickymart"]);
  for (const raw of offer.tags ?? []) {
    const norm = raw.trim().toLowerCase();
    if (norm.length >= 2 && norm.length <= 32 && !CTRL_RE.test(norm)) tagSet.add(norm);
    if (tagSet.size >= 20) break;
  }
  for (const t of tagSet) tags.push(["t", t]);

  const lines: string[] = [];
  if (note) lines.push(note);
  if (!parsedPrice) {
    const priceText = cleanLine(offer.price, 64);
    if (priceText) lines.push(`Price: ${priceText}`);
  }
  const link = (offer.link ?? "").trim();
  if (link && SAFE_HTTPS_RE.test(link)) lines.push(link);

  return {
    kind: NOSTR_KIND_NIP99_LISTING,
    created_at: createdAt,
    tags,
    content: lines.join("\n\n") || title,
  };
}
