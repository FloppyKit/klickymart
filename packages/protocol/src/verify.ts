/** Zero-Cloudflare BIP-340 Nostr event verification, kind parsers, merchant manifest verifier, and stall-task reducer. */
import * as secp from "@noble/secp256k1";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

if (!secp.hashes.sha256) secp.hashes.sha256 = sha256;
if (!secp.hashes.hmacSha256) secp.hashes.hmacSha256 = (key: Uint8Array, msg: Uint8Array) => hmac(sha256, key, msg);
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  ALL_CRAWL_NAMESPACES,
  MERCHANT_OFFERS_SCHEMA,
  MERCHANT_OFFER_LIMITS,
  NIP_CRAWL_NAMESPACE,
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_CRAWL_RECORD,
  NOSTR_KIND_DOMAIN_CLAIM,
  NOSTR_KIND_ENDPOINT_BINDING,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_MERCHANT_OFFERS,
  NOSTR_KIND_NEED,
  NOSTR_KIND_OFFER,
  NOSTR_KIND_SCOUT_FULFILLMENT,
  NOSTR_KIND_SCOUT_NEED,
  NOSTR_KIND_STALL,
  NOSTR_KIND_STORE_SUGGESTION,
  MERCHANT_OFFERS_D_PREFIX,
} from "./kinds.js";
import { canonicalOffersPayloadHash } from "./canonical.js";

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };
export type ParseResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const CTRL_RE = /[\r\n\x00-\x1f]/;
const ALLOWED_STOCK = new Set(["in", "out", "preorder", "backorder"]);
const ALLOWED_COND = new Set(["new", "used", "refurb"]);
const ALLOWED_STATUS = new Set(["crawled", "blocked-tos", "agents-not-welcome", "error"]);
const ALLOWED_PAYOUT_RAILS = new Set(["zap", "preimage", "nwc", "cashu", "cash", "allowance", "other"]);

export function nostrEventId(ev: Pick<NostrEvent, "pubkey" | "created_at" | "kind" | "tags" | "content">): string {
  const pre = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
  return bytesToHex(sha256(utf8ToBytes(pre)));
}

export function verifyNostrEvent(ev: unknown, expectedKind?: number): VerifyResult {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return { ok: false, reason: "event must be an object" };
  const e = ev as Partial<NostrEvent>;
  if (typeof e.id !== "string" || !HEX64.test(e.id)) return { ok: false, reason: "bad id" };
  if (typeof e.pubkey !== "string" || !HEX64.test(e.pubkey)) return { ok: false, reason: "bad pubkey" };
  if (typeof e.sig !== "string" || !HEX128.test(e.sig)) return { ok: false, reason: "bad sig" };
  if (typeof e.created_at !== "number" || !Number.isInteger(e.created_at) || e.created_at <= 0) {
    return { ok: false, reason: "bad created_at" };
  }
  if (typeof e.kind !== "number" || !Number.isInteger(e.kind) || e.kind < 0) {
    return { ok: false, reason: "bad kind" };
  }
  if (expectedKind !== undefined && e.kind !== expectedKind) {
    return { ok: false, reason: `expected kind ${expectedKind}, got ${e.kind}` };
  }
  if (!Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) {
    return { ok: false, reason: "bad tags" };
  }
  if (typeof e.content !== "string") return { ok: false, reason: "bad content" };

  const computed = nostrEventId(e as NostrEvent);
  if (computed !== e.id) return { ok: false, reason: "id mismatch" };
  try {
    const valid = secp.schnorr.verify(hexToBytes(e.sig), hexToBytes(e.id), hexToBytes(e.pubkey));
    return valid ? { ok: true } : { ok: false, reason: "invalid signature" };
  } catch {
    return { ok: false, reason: "invalid signature" };
  }
}

export function normalizeDomain(raw: string): string | null {
  let s = (raw ?? "").trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith("http://") || s.startsWith("https://")) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  s = s.replace(/\.$/, "");
  if (s.startsWith("www.")) s = s.slice(4);
  if (!DOMAIN_RE.test(s)) return null;
  return s;
}

function isIpOrPrivateHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (host.includes(":") || host.startsWith("[")) return true;
  return false;
}

export function sameDomainHttpsUrl(rawUrl: unknown, expectedDomain: string): string | null {
  if (typeof rawUrl !== "string") return null;
  const s = rawUrl.trim();
  if (!s || s.length > MERCHANT_OFFER_LIMITS.maxUrlLen || CTRL_RE.test(s)) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (isIpOrPrivateHost(host)) return null;
  const bare = host.startsWith("www.") ? host.slice(4) : host;
  if (bare !== expectedDomain && !bare.endsWith(`.${expectedDomain}`)) return null;
  return u.toString();
}

function tagValues(tags: string[][], name: string): string[] {
  return tags.filter((t) => t[0] === name && typeof t[1] === "string").map((t) => t[1]!);
}

function cleanOptStr(v: unknown, maxLen: number): string | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s) return null;
  if (s.length > maxLen || CTRL_RE.test(s)) return undefined;
  return s;
}

/* ------------------------------------------------------------------ *
 * Kind 31420 — Crawl Record
 * ------------------------------------------------------------------ */

export interface ParsedCrawlRecord {
  id: string;
  pubkey: string;
  created_at: number;
  domain: string;
  namespace: string;
  status: string;
  labels: string[];
  record: Record<string, unknown>;
}

/** Unknown tags, including optional inert tls_proof, are not read here. inspectTlsProof shape-checks that tag and always leaves tls_proof_verified false. */
export function parseCrawlRecordEvent(
  ev: unknown,
  opts: { acceptLegacyNamespace?: boolean } = {},
): ParseResult<ParsedCrawlRecord> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_CRAWL_RECORD);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const dTags = tagValues(e.tags, "d");
  if (dTags.length !== 1) return { ok: false, code: "bad_d", message: "must carry exactly one d tag" };
  const domain = normalizeDomain(dTags[0]!);
  if (!domain || domain !== dTags[0]) return { ok: false, code: "bad_domain", message: "d tag must be a canonical lowercase domain" };

  const allowedNs: readonly string[] = opts.acceptLegacyNamespace === false ? [NIP_CRAWL_NAMESPACE] : ALL_CRAWL_NAMESPACES;
  const lNsTags = tagValues(e.tags, "L");
  const namespace = lNsTags.find((x) => allowedNs.includes(x));
  if (!namespace) return { ok: false, code: "bad_namespace", message: `missing L tag in ${allowedNs.join("|")}` };

  let record: unknown;
  try {
    record = JSON.parse(e.content);
  } catch {
    return { ok: false, code: "bad_content", message: "content must be JSON" };
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { ok: false, code: "bad_content", message: "content must be a JSON object" };
  }
  const rec = record as Record<string, unknown>;
  if (rec.d !== domain) return { ok: false, code: "domain_mismatch", message: "content.d must match d tag" };
  if (typeof rec.status !== "string" || !ALLOWED_STATUS.has(rec.status)) {
    return { ok: false, code: "bad_status", message: "invalid crawl record status" };
  }
  const labels = e.tags.filter((t) => t[0] === "l" && typeof t[1] === "string" && t[2] === namespace).map((t) => t[1]!);
  const statusLabels = labels.filter((l) => l.startsWith("status:"));
  if (statusLabels.length !== 1 || statusLabels[0] !== `status:${rec.status}`) {
    return { ok: false, code: "status_mismatch", message: `indexed status:* label must match content.status (${rec.status})` };
  }
  return {
    ok: true,
    value: { id: e.id, pubkey: e.pubkey, created_at: e.created_at, domain, namespace, status: rec.status, labels, record: rec },
  };
}

/* ------------------------------------------------------------------ *
 * Kind 30420 — Stall / Chore Board (with additive v1.1 worker p tags)
 * ------------------------------------------------------------------ */

export interface ParsedStall {
  id: string;
  pubkey: string;
  created_at: number;
  d: string;
  name: string;
  offer: string;
  place: string;
  when: string;
  pay: string;
  link: string | null;
  country: string;
  metro: string | null;
  /** Additive v1.1 worker allowlist extracted from ["p", "<64-hex>", "<relay-hint>?", "worker"] tags. */
  workers: string[];
}

export function parseStallEvent(ev: unknown): ParseResult<ParsedStall> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_STALL);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const dTags = tagValues(e.tags, "d");
  if (dTags.length !== 1 || !SLUG_RE.test(dTags[0]!)) return { ok: false, code: "bad_d", message: "invalid stall d slug" };

  let body: unknown;
  try {
    body = JSON.parse(e.content);
  } catch {
    return { ok: false, code: "bad_content", message: "stall content must be JSON" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, code: "bad_content", message: "stall content must be a JSON object" };
  }
  const b = body as Record<string, unknown>;
  const name = cleanOptStr(b.name, 80);
  const offer = cleanOptStr(b.offer, 160);
  const place = cleanOptStr(b.place, 80);
  const when = cleanOptStr(b.when, 80);
  const pay = cleanOptStr(b.pay, 120);
  const link = cleanOptStr(b.link, 200);
  const country = typeof b.country === "string" ? b.country.trim().toLowerCase() : "";
  const metro = cleanOptStr(b.metro, 64);
  if (!name || !offer || !place || !when || !pay || link === undefined || metro === undefined || !/^[a-z]{2}$/.test(country)) {
    return { ok: false, code: "bad_fields", message: "stall missing required fields or invalid country" };
  }

  const workerSet = new Set<string>();
  for (const t of e.tags) {
    if (t[0] === "p" && t.length >= 4 && typeof t[1] === "string" && HEX64.test(t[1]) && typeof t[2] === "string") {
      if ((t[3] ?? "").trim().toLowerCase() === "worker") workerSet.add(t[1]);
    }
  }

  return {
    ok: true,
    value: {
      id: e.id,
      pubkey: e.pubkey,
      created_at: e.created_at,
      d: dTags[0]!,
      name,
      offer,
      place,
      when,
      pay,
      link,
      country,
      metro,
      workers: Array.from(workerSet),
    },
  };
}

/* ------------------------------------------------------------------ *
 * Kind 30421 — Person-Posted Stall Offer (single purpose only)
 * ------------------------------------------------------------------ */

export interface ParsedStallOffer {
  id: string;
  pubkey: string;
  created_at: number;
  d: string;
  stall_d: string;
  name: string;
  price: string;
  note: string | null;
  link: string | null;
  category: string;
  tags: string[];
}

export function parseStallOfferEvent(ev: unknown): ParseResult<ParsedStallOffer> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_OFFER);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const dTags = tagValues(e.tags, "d");
  if (dTags.length !== 1 || !SLUG_RE.test(dTags[0]!)) return { ok: false, code: "bad_d", message: "invalid offer d slug" };
  const aTags = tagValues(e.tags, "a");
  if (aTags.length !== 1) return { ok: false, code: "bad_a", message: "stall offer must carry exactly one a tag" };
  const m = aTags[0]!.match(new RegExp(`^${NOSTR_KIND_STALL}:([0-9a-f]{64}):([a-z0-9][a-z0-9-]{0,63})$`));
  if (!m || m[1] !== e.pubkey) return { ok: false, code: "bad_a", message: "a tag must point to the signer's own 30420 stall" };

  let body: unknown;
  try {
    body = JSON.parse(e.content);
  } catch {
    return { ok: false, code: "bad_content", message: "offer content must be JSON" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, code: "bad_content", message: "offer content must be a JSON object" };
  }
  const b = body as Record<string, unknown>;
  const name = cleanOptStr(b.name, 80);
  const price = cleanOptStr(b.price, 32);
  const note = cleanOptStr(b.note, 140);
  const link = cleanOptStr(b.link, 200);
  const category = typeof b.category === "string" ? b.category.trim().toLowerCase() : "";
  if (!name || !price || note === undefined || link === undefined || !SLUG_RE.test(category)) {
    return { ok: false, code: "bad_fields", message: "stall offer missing required fields" };
  }
  const tags = Array.isArray(b.tags)
    ? b.tags.filter((x): x is string => typeof x === "string" && x.trim().length >= 2 && x.trim().length <= 32).map((x) => x.trim().toLowerCase())
    : [];

  return {
    ok: true,
    value: {
      id: e.id,
      pubkey: e.pubkey,
      created_at: e.created_at,
      d: dTags[0]!,
      stall_d: m[2]!,
      name,
      price,
      note,
      link,
      category,
      tags,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Kind 30423 — Domain-Hosted Merchant Offers Manifest (klickymart-offers/1)
 * ------------------------------------------------------------------ */

export interface MerchantOfferEntry {
  name: string;
  price: number;
  currency: string;
  url: string;
  sku: string | null;
  gtin: string | null;
  mpn: string | null;
  brand: string | null;
  stock: string | null;
  condition: string | null;
}

export interface VerifiedMerchantManifest {
  domain: string;
  pubkey: string;
  updated_at: string;
  payload_sha256: string;
  offers: MerchantOfferEntry[];
}

export function verifyMerchantOffersManifest(
  rawJson: string,
  expectedDomainRaw: string,
  activeClaimPubkeys: ReadonlySet<string>,
  nowMs = Date.now(),
): ParseResult<VerifiedMerchantManifest> {
  const expectedDomain = normalizeDomain(expectedDomainRaw);
  if (!expectedDomain) return { ok: false, code: "bad_domain", message: "expectedDomain is invalid" };
  if (utf8ToBytes(rawJson).byteLength > MERCHANT_OFFER_LIMITS.maxBytes) {
    return { ok: false, code: "too_large", message: "manifest exceeds 512 KiB limit" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, code: "bad_json", message: "manifest is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "bad_shape", message: "manifest must be a JSON object" };
  }
  const m = parsed as Record<string, unknown>;
  if (m.schema !== MERCHANT_OFFERS_SCHEMA) {
    return { ok: false, code: "bad_schema", message: `schema must equal ${MERCHANT_OFFERS_SCHEMA}` };
  }
  const dom = typeof m.domain === "string" ? normalizeDomain(m.domain) : null;
  if (!dom || dom !== expectedDomain) {
    return { ok: false, code: "domain_mismatch", message: "manifest domain does not match expected domain" };
  }
  if (typeof m.updated_at !== "string" || Number.isNaN(Date.parse(m.updated_at))) {
    return { ok: false, code: "bad_time", message: "updated_at must be valid ISO-8601" };
  }
  if (!Array.isArray(m.offers)) return { ok: false, code: "bad_offers", message: "offers must be an array" };
  if (m.offers.length > MERCHANT_OFFER_LIMITS.maxOffers) {
    return { ok: false, code: "too_many_offers", message: `at most ${MERCHANT_OFFER_LIMITS.maxOffers} offers allowed` };
  }

  const sigCheck = verifyNostrEvent(m.event, NOSTR_KIND_MERCHANT_OFFERS);
  if (!sigCheck.ok) return { ok: false, code: "bad_sig", message: sigCheck.reason };
  const ev = m.event as NostrEvent;
  if (ev.content !== "") return { ok: false, code: "bad_content", message: "manifest event content must be empty" };

  const activeLower = new Set(Array.from(activeClaimPubkeys, (k) => k.trim().toLowerCase()));
  if (!activeLower.has(ev.pubkey)) {
    return { ok: false, code: "unclaimed_pubkey", message: "signer pubkey has no active verified domain claim" };
  }

  const nowS = Math.floor(nowMs / 1000);
  if (ev.created_at > nowS + MERCHANT_OFFER_LIMITS.maxSkewFutureS) {
    return { ok: false, code: "bad_time", message: "event created_at is too far in the future" };
  }
  if (ev.created_at < nowS - MERCHANT_OFFER_LIMITS.maxAgeS) {
    return { ok: false, code: "stale_event", message: "event created_at exceeds 90-day freshness window" };
  }

  const dTags = tagValues(ev.tags, "d");
  const rTags = tagValues(ev.tags, "r");
  const hTags = tagValues(ev.tags, "sha256");
  const expectedD = `${MERCHANT_OFFERS_D_PREFIX}${expectedDomain}`;
  if (dTags.length !== 1 || dTags[0] !== expectedD) {
    return { ok: false, code: "bad_tags", message: `event must carry d=${expectedD}` };
  }
  if (rTags.length !== 1 || rTags[0]?.toLowerCase() !== expectedDomain) {
    return { ok: false, code: "bad_tags", message: `event must carry r=${expectedDomain}` };
  }
  if (hTags.length !== 1 || !HEX64.test(hTags[0]!.toLowerCase())) {
    return { ok: false, code: "bad_tags", message: "event must carry one 64-hex sha256 tag" };
  }

  const computedHash = canonicalOffersPayloadHash({
    schema: m.schema as string,
    domain: m.domain as string,
    updated_at: m.updated_at as string,
    offers: m.offers,
  });
  if (hTags[0]!.toLowerCase() !== computedHash) {
    return { ok: false, code: "hash_mismatch", message: "event sha256 tag does not match canonical payload" };
  }

  const offers: MerchantOfferEntry[] = [];
  for (let i = 0; i < m.offers.length; i++) {
    const raw = m.offers[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, code: "bad_offer", message: `offer[${i}] must be an object` };
    }
    const row = raw as Record<string, unknown>;
    const name = cleanOptStr(row.name, MERCHANT_OFFER_LIMITS.maxNameLen);
    if (!name) return { ok: false, code: "bad_offer", message: `offer[${i}].name invalid` };
    if (typeof row.price !== "number" || !Number.isFinite(row.price) || row.price <= 0) {
      return { ok: false, code: "bad_offer", message: `offer[${i}].price must be a positive finite number` };
    }
    const cur = typeof row.currency === "string" ? row.currency.trim().toUpperCase() : "";
    if (!CURRENCY_RE.test(cur)) return { ok: false, code: "bad_offer", message: `offer[${i}].currency invalid` };
    const url = sameDomainHttpsUrl(row.url, expectedDomain);
    if (!url) return { ok: false, code: "off_domain_url", message: `offer[${i}].url must be HTTPS on ${expectedDomain}` };
    const brand = cleanOptStr(row.brand, MERCHANT_OFFER_LIMITS.maxBrandLen);
    const sku = cleanOptStr(row.sku, MERCHANT_OFFER_LIMITS.maxCodeLen);
    const gtin = cleanOptStr(row.gtin, MERCHANT_OFFER_LIMITS.maxCodeLen);
    const mpn = cleanOptStr(row.mpn, MERCHANT_OFFER_LIMITS.maxCodeLen);
    if (brand === undefined || sku === undefined || gtin === undefined || mpn === undefined) {
      return { ok: false, code: "bad_offer", message: `offer[${i}] has invalid metadata` };
    }
    const stock = row.stock === undefined || row.stock === null ? null : String(row.stock).trim().toLowerCase();
    if (stock !== null && !ALLOWED_STOCK.has(stock)) return { ok: false, code: "bad_offer", message: `offer[${i}].stock invalid` };
    const condition = row.condition === undefined || row.condition === null ? null : String(row.condition).trim().toLowerCase();
    if (condition !== null && !ALLOWED_COND.has(condition)) return { ok: false, code: "bad_offer", message: `offer[${i}].condition invalid` };

    offers.push({ name, price: row.price, currency: cur, url, sku, gtin, mpn, brand, stock, condition });
  }

  return {
    ok: true,
    value: { domain: expectedDomain, pubkey: ev.pubkey, updated_at: m.updated_at as string, payload_sha256: computedHash, offers },
  };
}

/* ------------------------------------------------------------------ *
 * Kinds 420 / 421 / 422 — Stall Tasks & Family Chores
 * ------------------------------------------------------------------ */

export interface ParsedTaskNeed {
  id: string;
  pubkey: string;
  created_at: number;
  stall_coord: string;
  stall_owner: string;
  stall_d: string;
  title: string;
  description: string;
  reward: string | null;
  due: string | null;
  /** Additive v1.1 recurring blueprint hint (relays never auto-sign; client uses it to 1-click mint fresh 420s). */
  recur: string | null;
}

export function parseTaskNeedEvent(ev: unknown): ParseResult<ParsedTaskNeed> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_NEED);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const aTags = tagValues(e.tags, "a");
  const coord = aTags.find((x) => x.startsWith(`${NOSTR_KIND_STALL}:`));
  if (!coord) return { ok: false, code: "bad_a", message: "stall task 420 must reference a 30420 stall via a tag" };
  const m = coord.match(new RegExp(`^${NOSTR_KIND_STALL}:([0-9a-f]{64}):([a-z0-9][a-z0-9-]{0,63})$`));
  if (!m || m[1] !== e.pubkey) {
    return { ok: false, code: "bad_a", message: "stall task 420 must be signed by the 30420 stall owner" };
  }
  const titleTag = cleanOptStr(tagValues(e.tags, "title")[0] ?? null, 120);
  const desc = e.content.trim();
  const title = titleTag ?? (desc.split("\n")[0]?.slice(0, 120) || null);
  if (!title || titleTag === undefined) return { ok: false, code: "bad_title", message: "task must carry a title or non-empty content" };
  const reward = cleanOptStr(tagValues(e.tags, "reward")[0] ?? null, 80);
  const due = cleanOptStr(tagValues(e.tags, "due")[0] ?? null, 64);
  const recur = cleanOptStr(tagValues(e.tags, "recur")[0] ?? null, 64);
  if (reward === undefined || due === undefined || recur === undefined) {
    return { ok: false, code: "bad_tags", message: "invalid reward, due, or recur tag" };
  }
  return {
    ok: true,
    value: {
      id: e.id,
      pubkey: e.pubkey,
      created_at: e.created_at,
      stall_coord: coord,
      stall_owner: m[1]!,
      stall_d: m[2]!,
      title,
      description: desc,
      reward,
      due,
      recur,
    },
  };
}

export interface ParsedTaskFulfillment {
  id: string;
  pubkey: string;
  created_at: number;
  need_id: string;
  owner_pubkey: string;
  note: string;
}

export function parseTaskFulfillmentEvent(ev: unknown): ParseResult<ParsedTaskFulfillment> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_FULFILLMENT);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const needId = tagValues(e.tags, "e").find((x) => HEX64.test(x));
  const owner = tagValues(e.tags, "p").find((x) => HEX64.test(x));
  if (!needId) return { ok: false, code: "bad_e", message: "421 fulfillment must reference a 420 event id via e tag" };
  if (!owner) return { ok: false, code: "bad_p", message: "421 fulfillment must reference the task owner via p tag" };
  if (e.content.length > 2000) return { ok: false, code: "too_large", message: "421 completion note too long" };
  return {
    ok: true,
    value: { id: e.id, pubkey: e.pubkey, created_at: e.created_at, need_id: needId, owner_pubkey: owner, note: e.content.trim() },
  };
}

export interface ParsedTaskAcceptance {
  id: string;
  pubkey: string;
  created_at: number;
  need_id: string;
  fulfillment_id: string;
  payout_rail: string | null;
  payout_proof: string | null;
  note: string;
}

/** Unknown tags, including optional inert tls_proof, do not complete or pay a loop. inspectTlsProof never sets tls_proof_verified. */
export function parseTaskAcceptanceEvent(ev: unknown): ParseResult<ParsedTaskAcceptance> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_ACCEPTANCE);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const eTags = e.tags.filter((t) => t[0] === "e" && typeof t[1] === "string" && HEX64.test(t[1]));
  const needTag = eTags.find((t) => t[3] === "need");
  const fulTag = eTags.find((t) => t[3] === "fulfillment");
  if (!needTag || !fulTag || needTag[1] === fulTag[1]) {
    return { ok: false, code: "bad_e", message: "422 task acceptance must carry explicit e tags with need and fulfillment markers" };
  }
  const payoutTag = e.tags.find((t) => t[0] === "payout" && typeof t[1] === "string");
  let payoutRail: string | null = null;
  let payoutProof: string | null = null;
  if (payoutTag) {
    const rail = payoutTag[1]!.trim().toLowerCase();
    if (!ALLOWED_PAYOUT_RAILS.has(rail)) return { ok: false, code: "bad_payout", message: "unknown payout rail" };
    payoutRail = rail;
    payoutProof = cleanOptStr(payoutTag[2] ?? null, 512) ?? null;
  } else {
    for (const legacy of ["zap", "preimage", "cashu"] as const) {
      const val = tagValues(e.tags, legacy)[0];
      if (val) {
        payoutRail = legacy;
        payoutProof = val.slice(0, 512);
        break;
      }
    }
  }
  return {
    ok: true,
    value: {
      id: e.id,
      pubkey: e.pubkey,
      created_at: e.created_at,
      need_id: needTag[1]!,
      fulfillment_id: fulTag[1]!,
      payout_rail: payoutRail,
      payout_proof: payoutProof,
      note: e.content.trim(),
    },
  };
}

export interface DerivedTaskState {
  state: "open" | "submitted" | "completed";
  need_id: string;
  owner_pubkey: string;
  valid_fulfillments: ParsedTaskFulfillment[];
  acceptance: ParsedTaskAcceptance | null;
}

/** Deterministic stall-task state reducer (zero central DB, ten-key Sybil-proof):
 *  - Only a valid 422 signed by `need.pubkey` referencing `need.id` and a matching 421 moves the task to "completed".
 *  - Non-author 422s are ignored completely.
 *  - Optional `allowedWorkers` (from NIP-02 follows in v1 or 30420 worker p-tags in v1.1) filters 421 claims. */
export function deriveTaskState(
  need: ParsedTaskNeed,
  fulfillments: readonly ParsedTaskFulfillment[],
  acceptances: readonly ParsedTaskAcceptance[],
  opts: { allowedWorkers?: ReadonlySet<string> } = {},
): DerivedTaskState {
  const allowed = opts.allowedWorkers ? new Set(Array.from(opts.allowedWorkers, (k) => k.toLowerCase())) : null;
  const matchingFulfillments = fulfillments
    .filter((f) => f.need_id === need.id && f.owner_pubkey === need.pubkey)
    .filter((f) => !allowed || allowed.has(f.pubkey.toLowerCase()))
    .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));

  const fulIds = new Set(matchingFulfillments.map((f) => f.id));
  const ownerAcceptances = acceptances
    .filter((a) => a.pubkey === need.pubkey && a.need_id === need.id && fulIds.has(a.fulfillment_id))
    .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));

  const accepted = ownerAcceptances[0] ?? null;
  if (accepted) {
    return { state: "completed", need_id: need.id, owner_pubkey: need.pubkey, valid_fulfillments: matchingFulfillments, acceptance: accepted };
  }
  if (matchingFulfillments.length > 0) {
    return { state: "submitted", need_id: need.id, owner_pubkey: need.pubkey, valid_fulfillments: matchingFulfillments, acceptance: null };
  }
  return { state: "open", need_id: need.id, owner_pubkey: need.pubkey, valid_fulfillments: [], acceptance: null };
}

/* ------------------------------------------------------------------ *
 * Kinds 30425 / 1426 — Scout freshness (not stall 420 / 421)
 * Reward text is informational only and is not an input to ranking.
 * ------------------------------------------------------------------ */

const SCOUT_SCOPES = new Set(["basic", "checkout", "402", "offers"]);

function exactScoutDomain(raw: string): string | null {
  if (typeof raw !== "string" || !raw || raw !== raw.trim() || CTRL_RE.test(raw)) return null;
  if (raw !== raw.toLowerCase() || raw.startsWith("www.")) return null;
  if (isIpOrPrivateHost(raw) || !DOMAIN_RE.test(raw)) return null;
  return raw;
}

export interface ParsedScoutNeed {
  id: string;
  pubkey: string;
  created_at: number;
  domain: string;
  scope: "basic" | "checkout" | "402" | "offers";
  reward: string | null;
  max_age_s: number | null;
}

/** Freshness probe. Does not accept stall tasks: kind must be 30425, not 420. */
export function parseScoutNeedEvent(ev: unknown): ParseResult<ParsedScoutNeed> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_SCOUT_NEED);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  if (!tagValues(e.tags, "L").includes(NIP_CRAWL_NAMESPACE)) {
    return { ok: false, code: "bad_namespace", message: "scout need must carry L=klickymart" };
  }
  const labelOk = e.tags.some((t) => t[0] === "l" && t[1] === "scout-need" && t[2] === NIP_CRAWL_NAMESPACE);
  if (!labelOk) return { ok: false, code: "bad_label", message: "scout need must carry l=scout-need in the klickymart namespace" };
  const dTags = tagValues(e.tags, "d");
  const rTags = tagValues(e.tags, "r");
  if (dTags.length !== 1 || rTags.length !== 1) {
    return { ok: false, code: "bad_domain", message: "scout need must carry exactly one d tag and one r tag" };
  }
  const domain = exactScoutDomain(rTags[0]!);
  if (!domain || dTags[0] !== domain) {
    return { ok: false, code: "bad_domain", message: "d and r must be the same canonical registrable domain" };
  }
  const scopes = tagValues(e.tags, "scope");
  if (scopes.length > 1) return { ok: false, code: "bad_scope", message: "at most one scope tag" };
  let scope: ParsedScoutNeed["scope"] = "checkout";
  if (scopes.length === 1) {
    if (!SCOUT_SCOPES.has(scopes[0]!)) return { ok: false, code: "bad_scope", message: "scope must be basic, checkout, 402, or offers" };
    scope = scopes[0] as ParsedScoutNeed["scope"];
  }
  const rewards = tagValues(e.tags, "reward");
  if (rewards.length > 1) return { ok: false, code: "bad_reward", message: "at most one reward tag" };
  let reward: string | null = null;
  if (rewards.length === 1) {
    const cleaned = cleanOptStr(rewards[0], 80);
    if (!cleaned) return { ok: false, code: "bad_reward", message: "reward must be printable text of at most 80 characters" };
    reward = cleaned;
  }
  const ages = tagValues(e.tags, "max_age_s");
  if (ages.length > 1) return { ok: false, code: "bad_max_age", message: "at most one max_age_s tag" };
  let maxAge: number | null = null;
  if (ages.length === 1) {
    if (!/^[1-9][0-9]{0,8}$/.test(ages[0]!)) {
      return { ok: false, code: "bad_max_age", message: "max_age_s must be a positive integer" };
    }
    maxAge = Number(ages[0]);
  }
  return {
    ok: true,
    value: { id: e.id, pubkey: e.pubkey, created_at: e.created_at, domain, scope, reward, max_age_s: maxAge },
  };
}

export interface ParsedScoutFulfillment {
  id: string;
  pubkey: string;
  created_at: number;
  need_id: string;
  requester_pubkey: string;
  record_coord: string;
  need_coord: string;
  domain: string;
}

/** Links a scout's own 31420 to the 30425 need it answers. Signer must be the coordinate pubkey. */
export function parseScoutFulfillmentEvent(ev: unknown): ParseResult<ParsedScoutFulfillment> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_SCOUT_FULFILLMENT);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  if (!tagValues(e.tags, "L").includes(NIP_CRAWL_NAMESPACE)) {
    return { ok: false, code: "bad_namespace", message: "scout fulfillment must carry L=klickymart" };
  }
  const needIds = tagValues(e.tags, "e").filter((x) => HEX64.test(x));
  const requesters = tagValues(e.tags, "p").filter((x) => HEX64.test(x));
  if (needIds.length !== 1) return { ok: false, code: "bad_e", message: "1426 must reference exactly one scout-need id via e" };
  if (requesters.length !== 1) return { ok: false, code: "bad_p", message: "1426 must reference exactly one requester pubkey via p" };
  const aTags = tagValues(e.tags, "a");
  if (aTags.length !== 2) return { ok: false, code: "bad_a", message: "1426 must carry exactly two a tags" };
  const recordCoord = aTags.find((a) => a.startsWith(`${NOSTR_KIND_CRAWL_RECORD}:`));
  const needCoord = aTags.find((a) => a.startsWith(`${NOSTR_KIND_SCOUT_NEED}:`));
  if (!recordCoord || !needCoord || aTags.filter((a) => a.startsWith(`${NOSTR_KIND_CRAWL_RECORD}:`)).length !== 1 || aTags.filter((a) => a.startsWith(`${NOSTR_KIND_SCOUT_NEED}:`)).length !== 1) {
    return { ok: false, code: "bad_a", message: "1426 a tags must be 31420:<signer>:<domain> and 30425:<requester>:<domain>" };
  }
  const parts = recordCoord.split(":");
  if (parts.length !== 3 || parts[0] !== String(NOSTR_KIND_CRAWL_RECORD) || !HEX64.test(parts[1]!) || parts[1] !== e.pubkey) {
    return { ok: false, code: "bad_a", message: "1426 a tag must be 31420:<signer>:<domain>" };
  }
  const domain = exactScoutDomain(parts[2]!);
  if (!domain) return { ok: false, code: "bad_domain", message: "1426 coordinate domain is not a registrable domain" };
  const needParts = needCoord.split(":");
  if (needParts.length !== 3 || needParts[0] !== String(NOSTR_KIND_SCOUT_NEED) || !HEX64.test(needParts[1]!) || needParts[1] !== requesters[0] || exactScoutDomain(needParts[2]!) !== domain) {
    return { ok: false, code: "bad_a", message: "1426 need a tag must be 30425:<requester>:<domain> matching p, d, and r" };
  }
  const rs = tagValues(e.tags, "r");
  const ds = tagValues(e.tags, "d");
  if (rs.length !== 1 || rs[0] !== domain || ds.length !== 1 || ds[0] !== domain) {
    return { ok: false, code: "bad_domain", message: "1426 d and r must match the 31420 coordinate domain" };
  }
  return {
    ok: true,
    value: {
      id: e.id,
      pubkey: e.pubkey,
      created_at: e.created_at,
      need_id: needIds[0]!,
      requester_pubkey: requesters[0]!,
      record_coord: recordCoord,
      need_coord: needCoord,
      domain,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Kinds 1420 (Store Suggestion), 1423 (Domain Claim), 30422 (Binding)
 * ------------------------------------------------------------------ */

export function parseStoreSuggestionEvent(ev: unknown): ParseResult<{ id: string; pubkey: string; domain: string; categories: string[] }> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_STORE_SUGGESTION);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const r = tagValues(e.tags, "r")[0] ?? "";
  const domain = normalizeDomain(r);
  if (!domain) return { ok: false, code: "bad_domain", message: "1420 must carry a valid registrable domain in r tag" };
  return { ok: true, value: { id: e.id, pubkey: e.pubkey, domain, categories: tagValues(e.tags, "t") } };
}

export function parseDomainClaimEvent(ev: unknown): ParseResult<{ id: string; pubkey: string; domain: string }> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_DOMAIN_CLAIM);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const claim = tagValues(e.tags, "claim")[0] ?? tagValues(e.tags, "r")[0] ?? "";
  const domain = normalizeDomain(claim);
  if (!domain) return { ok: false, code: "bad_domain", message: "1423 must carry a valid domain in claim/r tag" };
  return { ok: true, value: { id: e.id, pubkey: e.pubkey, domain } };
}

export function parseEndpointBindingEvent(ev: unknown): ParseResult<{ id: string; pubkey: string; d: string; endpoints: Record<string, unknown> }> {
  const v = verifyNostrEvent(ev, NOSTR_KIND_ENDPOINT_BINDING);
  if (!v.ok) return { ok: false, code: "bad_sig", message: v.reason };
  const e = ev as NostrEvent;
  const d = tagValues(e.tags, "d")[0] ?? "";
  if (!d) return { ok: false, code: "bad_d", message: "30422 must carry a d tag" };
  let obj: unknown;
  try {
    obj = JSON.parse(e.content);
  } catch {
    return { ok: false, code: "bad_content", message: "30422 content must be JSON" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, code: "bad_content", message: "30422 content must be a JSON object" };
  }
  return { ok: true, value: { id: e.id, pubkey: e.pubkey, d, endpoints: obj as Record<string, unknown> } };
}
