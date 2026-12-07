/** GO-KM-STEP6-MERCHANT-SELF-UPDATES:
 * Domain-hosted signed /.well-known/klickymart-offers.json verifier, KV/D1 loader, and offer-only merger.
 *
 * Mechanism-design guardrails (fail-closed):
 * 1. Active verified domain claim (store_claims.status = 'active') required for exact registrable domain.
 * 2. Signed by that claimed BIP-340 Nostr pubkey via kind 30421 event committing to canonical SHA-256 of payload.
 * 3. Every offer URL must be HTTPS on that exact registrable domain (no off-domain / affiliate / credentials / IP / private hosts).
 * 4. Strict size (<= 512 KiB), count (<= 500 offers/domain), positive finite price, and timestamp bounds ([-90d, +600s]).
 * 5. Overrides crawled offers for that domain ONLY; never modifies ag/co/tos/ar/guest/btc and grants zero rank lift.
 * 6. Revoked / dns-removed / page-removed / missing claims immediately fall back to KlickyBot crawled offers.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { verifyNostrEvent } from "./nostr-verify";
import { NOSTR_KIND_OFFER } from "./nostr-kinds";
import type { NostrEventLine } from "./nostr-record-source";
import { normalizeSubmitDomain } from "./submissions";
import type { Offer } from "./offers";

export const MERCHANT_OFFERS_SCHEMA = "klickymart-offers/1";
export const MERCHANT_OFFERS_PATH = "/.well-known/klickymart-offers.json";
export const MERCHANT_OFFERS_KV_PREFIX = "merchant-offers:";
export const MERCHANT_OFFER_LIMITS = {
  maxBytes: 512 * 1024,
  maxOffers: 500,
  maxNameLen: 200,
  maxUrlLen: 500,
  maxBrandLen: 120,
  maxCodeLen: 64,
  maxSkewFutureS: 600,
  maxAgeS: 90 * 86400,
} as const;

const ALLOWED_STOCK = new Set(["in", "out", "preorder", "backorder"]);
const ALLOWED_COND = new Set(["new", "used", "refurb"]);
const CURRENCY_RE = /^[A-Z]{3}$/;
const CTRL_RE = /[\r\n\x00-\x1f]/;

export interface MerchantOfferInput {
  name: string;
  price: number;
  currency: string;
  url: string;
  sku?: string | null;
  gtin?: string | null;
  mpn?: string | null;
  brand?: string | null;
  stock?: string | null;
  condition?: string | null;
}

export interface MerchantOffersManifest {
  schema: string;
  domain: string;
  updated_at: string;
  offers: MerchantOfferInput[];
  event: NostrEventLine;
}

export type VerifyManifestResult =
  | { ok: true; domain: string; pubkey: string; updated_at: string; payload_sha256: string; offers: Offer[] }
  | { ok: false; code: string; message: string };

/** RFC 8785 (JCS) / ECMAScript Number::toString canonical number formatting (matches Python canonical_number byte-for-byte). */
export function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) return "null";
  return Object.is(value, -0) || value === 0 ? "0" : String(value);
}

/** Deterministic RFC 8785-style canonical JSON serialization (keys sorted recursively, compact, UTF-8). */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return canonicalNumber(value);
  if (typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function canonicalOffersPayloadHash(manifest: Pick<MerchantOffersManifest, "schema" | "domain" | "updated_at" | "offers">): string {
  const payload = {
    schema: manifest.schema,
    domain: manifest.domain,
    updated_at: manifest.updated_at,
    offers: manifest.offers,
  };
  return bytesToHex(sha256(utf8ToBytes(canonicalJson(payload))));
}

function sameRegistrableHttpsUrl(rawUrl: unknown, expectedDomain: string): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MERCHANT_OFFER_LIMITS.maxUrlLen) return null;
  if (CTRL_RE.test(trimmed)) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const norm = normalizeSubmitDomain(u.hostname);
  if (!norm.ok) return null;
  if (norm.domain !== expectedDomain) return null;
  return u.toString();
}

function optCleanStr(v: unknown, maxLen: number): string | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s) return null;
  if (s.length > maxLen || CTRL_RE.test(s)) return undefined;
  return s;
}

export function verifyMerchantOffersManifest(
  rawJson: string,
  expectedDomainRaw: string,
  activeClaimPubkeys: ReadonlySet<string>,
  nowMs = Date.now(),
): VerifyManifestResult {
  const fail = (code: string, message: string): VerifyManifestResult => ({ ok: false, code, message });

  if (typeof rawJson !== "string" || utf8ToBytes(rawJson).length > MERCHANT_OFFER_LIMITS.maxBytes) {
    return fail("too_large", `manifest exceeds ${MERCHANT_OFFER_LIMITS.maxBytes} bytes`);
  }
  const domCheck = normalizeSubmitDomain(expectedDomainRaw);
  if (!domCheck.ok) return fail("bad_domain", domCheck.message);
  const expectedDomain = domCheck.domain;

  if (!activeClaimPubkeys || activeClaimPubkeys.size === 0) {
    return fail("claim_required", `no active verified domain claim for ${expectedDomain}`);
  }
  const allowedKeys = new Set<string>();
  for (const k of activeClaimPubkeys) {
    if (typeof k === "string" && /^[0-9a-f]{64}$/i.test(k)) allowedKeys.add(k.toLowerCase());
  }
  if (allowedKeys.size === 0) {
    return fail("claim_required", `no valid active claim pubkey for ${expectedDomain}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return fail("bad_json", "manifest must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail("bad_manifest", "manifest must be a JSON object");
  }
  const m = parsed as Record<string, unknown>;
  if (m.schema !== MERCHANT_OFFERS_SCHEMA) {
    return fail("bad_schema", `schema must be "${MERCHANT_OFFERS_SCHEMA}"`);
  }
  if (typeof m.domain !== "string") {
    return fail("bad_domain", "manifest.domain required");
  }
  const manifestDom = normalizeSubmitDomain(m.domain);
  if (!manifestDom.ok || manifestDom.domain !== expectedDomain) {
    return fail("domain_mismatch", `manifest.domain must match claimed domain ${expectedDomain}`);
  }
  if (typeof m.updated_at !== "string" || Number.isNaN(Date.parse(m.updated_at))) {
    return fail("bad_timestamp", "manifest.updated_at must be a valid ISO-8601 timestamp");
  }
  if (!Array.isArray(m.offers)) {
    return fail("bad_offers", "manifest.offers must be an array");
  }
  if (m.offers.length > MERCHANT_OFFER_LIMITS.maxOffers) {
    return fail("too_many_offers", `manifest exceeds cap of ${MERCHANT_OFFER_LIMITS.maxOffers} offers`);
  }

  const ev = m.event as NostrEventLine | undefined;
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
    return fail("missing_event", "manifest.event (signed kind 30421) is required");
  }
  const sigCheck = verifyNostrEvent(ev, NOSTR_KIND_OFFER);
  if (!sigCheck.ok) {
    return fail("bad_signature", sigCheck.reason);
  }
  if (!ev.pubkey || typeof ev.created_at !== "number" || !Array.isArray(ev.tags)) {
    return fail("bad_signature", "malformed event");
  }
  const signer = ev.pubkey.toLowerCase();
  if (!allowedKeys.has(signer)) {
    return fail("claim_required", "event signer does not match an active verified domain claim");
  }

  const nowS = Math.floor(nowMs / 1000);
  if (ev.created_at > nowS + MERCHANT_OFFER_LIMITS.maxSkewFutureS) {
    return fail("bad_time", "event created_at is too far in the future");
  }
  if (ev.created_at < nowS - MERCHANT_OFFER_LIMITS.maxAgeS) {
    return fail("stale_event", "event created_at is older than 90 days");
  }

  const dTags = ev.tags.filter((t) => Array.isArray(t) && t[0] === "d").map((t) => t[1]);
  const rTags = ev.tags.filter((t) => Array.isArray(t) && t[0] === "r").map((t) => t[1]);
  const hTags = ev.tags.filter((t) => Array.isArray(t) && t[0] === "sha256").map((t) => t[1]);
  const expectedD = `klickymart-offers:${expectedDomain}`;
  if (dTags.length !== 1 || dTags[0] !== expectedD) {
    return fail("bad_tags", `event must carry exactly one d tag "${expectedD}"`);
  }
  if (rTags.length !== 1 || rTags[0]?.toLowerCase() !== expectedDomain) {
    return fail("bad_tags", `event must carry exactly one r tag "${expectedDomain}"`);
  }
  if (hTags.length !== 1 || !/^[0-9a-f]{64}$/i.test(hTags[0] ?? "")) {
    return fail("bad_tags", "event must carry exactly one 64-hex sha256 tag");
  }

  const computedHash = canonicalOffersPayloadHash({
    schema: m.schema as string,
    domain: m.domain as string,
    updated_at: m.updated_at as string,
    offers: m.offers as MerchantOfferInput[],
  });
  if (hTags[0]!.toLowerCase() !== computedHash) {
    return fail("hash_mismatch", "event sha256 tag does not match canonical manifest payload");
  }

  const srcUrl = `https://${expectedDomain}${MERCHANT_OFFERS_PATH}`;
  const out: Offer[] = [];
  for (let i = 0; i < m.offers.length; i++) {
    const raw = m.offers[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return fail("bad_offer", `offer[${i}] must be an object`);
    }
    const row = raw as Record<string, unknown>;
    const name = optCleanStr(row.name, MERCHANT_OFFER_LIMITS.maxNameLen);
    if (!name) return fail("bad_offer", `offer[${i}].name must be a non-empty string`);
    if (typeof row.price !== "number" || !Number.isFinite(row.price) || row.price <= 0) {
      return fail("bad_offer", `offer[${i}].price must be a positive finite number`);
    }
    const cur = typeof row.currency === "string" ? row.currency.trim().toUpperCase() : "";
    if (!CURRENCY_RE.test(cur)) {
      return fail("bad_offer", `offer[${i}].currency must be a 3-letter ISO code`);
    }
    const url = sameRegistrableHttpsUrl(row.url, expectedDomain);
    if (!url) {
      return fail("off_domain_url", `offer[${i}].url must be an https URL on claimed domain ${expectedDomain}`);
    }
    const brand = optCleanStr(row.brand, MERCHANT_OFFER_LIMITS.maxBrandLen);
    const sku = optCleanStr(row.sku, MERCHANT_OFFER_LIMITS.maxCodeLen);
    const gtin = optCleanStr(row.gtin, MERCHANT_OFFER_LIMITS.maxCodeLen);
    const mpn = optCleanStr(row.mpn, MERCHANT_OFFER_LIMITS.maxCodeLen);
    if (brand === undefined || sku === undefined || gtin === undefined || mpn === undefined) {
      return fail("bad_offer", `offer[${i}] has invalid string metadata`);
    }
    const stockRaw = row.stock === undefined || row.stock === null ? null : String(row.stock).trim().toLowerCase();
    if (stockRaw !== null && !ALLOWED_STOCK.has(stockRaw)) {
      return fail("bad_offer", `offer[${i}].stock must be in|out|preorder|backorder|null`);
    }
    const condRaw = row.condition === undefined || row.condition === null ? null : String(row.condition).trim().toLowerCase();
    if (condRaw !== null && !ALLOWED_COND.has(condRaw)) {
      return fail("bad_offer", `offer[${i}].condition must be new|used|refurb|null`);
    }

    out.push({
      d: expectedDomain,
      n: name,
      b: brand,
      g: gtin,
      m: mpn,
      s: sku,
      p: row.price,
      c: cur,
      st: stockRaw,
      cd: condRaw,
      sl: null,
      u: url,
      me: "merchant-signed",
      src: srcUrl,
      t: m.updated_at as string,
      signed_by: signer,
    });
  }

  return {
    ok: true,
    domain: expectedDomain,
    pubkey: signer,
    updated_at: m.updated_at as string,
    payload_sha256: computedHash,
    offers: out,
  };
}

/** Merge verified merchant-signed overrides into crawled offers.
 *  - Replaces crawled offers ONLY for domains that have BOTH an active verified claim AND verified merchant offers
 *    signed by one of that domain's active claimed pubkeys.
 *  - If a claim is revoked/removed (absent from activeClaimsByDomain), immediately falls back to crawled offers.
 *  - Never touches crawled rows for any other domain.
 */
export function mergeMerchantOffers(
  crawledOffers: readonly Offer[],
  merchantOffersByDomain: ReadonlyMap<string, readonly Offer[]>,
  activeClaimsByDomain: ReadonlyMap<string, ReadonlySet<string>>,
): Offer[] {
  const activeOverrides = new Map<string, Offer[]>();
  for (const [rawDomain, rows] of merchantOffersByDomain.entries()) {
    const dom = normalizeSubmitDomain(rawDomain);
    if (!dom.ok) continue;
    const claimedKeysRaw = activeClaimsByDomain.get(dom.domain);
    if (!claimedKeysRaw || claimedKeysRaw.size === 0) continue;
    const claimedKeys = new Set([...claimedKeysRaw].map((k) => k.toLowerCase()));
    const validRows = rows.filter(
      (o) =>
        o.me === "merchant-signed" &&
        o.d === dom.domain &&
        typeof o.signed_by === "string" &&
        claimedKeys.has(o.signed_by.toLowerCase()),
    );
    if (validRows.length === rows.length) {
      activeOverrides.set(dom.domain, validRows);
    }
  }

  if (activeOverrides.size === 0) return [...crawledOffers];

  const merged: Offer[] = [];
  for (const o of crawledOffers) {
    const norm = normalizeSubmitDomain(o.d);
    const key = norm.ok ? norm.domain : o.d.toLowerCase().replace(/^www\./, "");
    if (!activeOverrides.has(key)) merged.push(o);
  }
  for (const rows of activeOverrides.values()) {
    for (const o of rows) merged.push(o);
  }
  return merged;
}

/** Load active claimed pubkeys per domain from D1 store_claims table (fail-closed on missing DB).
 *  Optional `domains` filter narrows the D1 scan to only the specific domains that have cached manifests. */
export async function loadActiveClaimsByDomain(
  db: D1Database | undefined,
  domains?: readonly string[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!db) return out;
  let rows: { domain: string; pubkey: string }[] = [];
  if (domains && domains.length > 0) {
    const uniq = Array.from(new Set(domains.map((d) => d.trim().toLowerCase()).filter(Boolean)));
    for (let i = 0; i < uniq.length; i += 50) {
      const chunk = uniq.slice(i, i + 50);
      const placeholders = chunk.map(() => "?").join(",");
      const part =
        (
          await db
            .prepare(`SELECT domain, pubkey FROM store_claims WHERE status = 'active' AND domain IN (${placeholders})`)
            .bind(...chunk)
            .all<{ domain: string; pubkey: string }>()
        ).results ?? [];
      rows.push(...part);
    }
  } else {
    rows =
      (await db.prepare("SELECT domain, pubkey FROM store_claims WHERE status = 'active'").all<{ domain: string; pubkey: string }>())
        .results ?? [];
  }
  for (const r of rows) {
    const d = (r.domain ?? "").trim().toLowerCase();
    const pk = (r.pubkey ?? "").trim().toLowerCase();
    if (!d || !/^[0-9a-f]{64}$/.test(pk)) continue;
    let set = out.get(d);
    if (!set) {
      set = new Set<string>();
      out.set(d, set);
    }
    set.add(pk);
  }
  return out;
}

const KV_FETCH_CONCURRENCY = 20;

async function listAllMerchantOfferDomains(kv: KVNamespace): Promise<string[]> {
  const domainSet = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({ prefix: MERCHANT_OFFERS_KV_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const k of page.keys ?? []) {
      const rawDom = k.name.slice(MERCHANT_OFFERS_KV_PREFIX.length);
      const norm = normalizeSubmitDomain(rawDom);
      if (norm.ok) domainSet.add(norm.domain);
    }
    if (page.list_complete) break;
    const nextCursor = "cursor" in page && typeof page.cursor === "string" && page.cursor.length > 0 ? page.cursor : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return Array.from(domainSet);
}

/** Production request-path loader:
 *  - Domain-scoped queries bypass KV.list completely (single KV.get + 0 D1 reads when absent, 1-domain D1 lookup when present).
 *  - Broad queries paginate KV.list across all cursor pages (0 D1 reads when empty), batch D1 store_claims lookups (50/query),
 *    and fetch KV manifests only for active claimed domains in bounded concurrent batches.
 *  - Verifies every manifest fail-closed against live active D1 claims so revocation takes effect immediately. */
export async function applyMerchantOfferOverrides(
  crawledOffers: readonly Offer[],
  env: { DB?: D1Database; KV?: KVNamespace },
  opts?: number | { domain?: string | null; nowMs?: number },
): Promise<Offer[]> {
  if (!env.KV || !env.DB) return [...crawledOffers];
  const nowMs = typeof opts === "number" ? opts : (opts?.nowMs ?? Date.now());
  const scopedRaw = typeof opts === "object" && opts?.domain ? opts.domain : null;

  if (scopedRaw) {
    const norm = normalizeSubmitDomain(scopedRaw);
    if (!norm.ok) return [...crawledOffers];
    const d = norm.domain;
    let raw: string | null = null;
    try {
      raw = await env.KV.get(`${MERCHANT_OFFERS_KV_PREFIX}${d}`);
    } catch {
      return [...crawledOffers];
    }
    if (!raw) return [...crawledOffers];
    let activeClaims: Map<string, Set<string>>;
    try {
      activeClaims = await loadActiveClaimsByDomain(env.DB, [d]);
    } catch {
      return [...crawledOffers];
    }
    const pubkeys = activeClaims.get(d);
    if (!pubkeys || pubkeys.size === 0) return [...crawledOffers];
    const v = verifyMerchantOffersManifest(raw, d, pubkeys, nowMs);
    if (!v.ok) return [...crawledOffers];
    return mergeMerchantOffers(crawledOffers, new Map([[d, v.offers]]), activeClaims);
  }

  let domains: string[] = [];
  try {
    domains = await listAllMerchantOfferDomains(env.KV);
  } catch {
    return [...crawledOffers];
  }
  if (domains.length === 0) return [...crawledOffers];

  let activeClaims: Map<string, Set<string>>;
  try {
    activeClaims = await loadActiveClaimsByDomain(env.DB, domains);
  } catch {
    return [...crawledOffers];
  }
  if (activeClaims.size === 0) return [...crawledOffers];

  const claimedDomains = domains.filter((d) => (activeClaims.get(d)?.size ?? 0) > 0);
  const verifiedByDomain = new Map<string, Offer[]>();
  for (let i = 0; i < claimedDomains.length; i += KV_FETCH_CONCURRENCY) {
    const batch = claimedDomains.slice(i, i + KV_FETCH_CONCURRENCY);
    await Promise.all(
      batch.map(async (d) => {
        const pubkeys = activeClaims.get(d);
        if (!pubkeys || pubkeys.size === 0) return;
        try {
          const raw = await env.KV!.get(`${MERCHANT_OFFERS_KV_PREFIX}${d}`);
          if (!raw) return;
          const v = verifyMerchantOffersManifest(raw, d, pubkeys, nowMs);
          if (v.ok) verifiedByDomain.set(d, v.offers);
        } catch {
          /* fail closed for this domain */
        }
      }),
    );
  }
  return mergeMerchantOffers(crawledOffers, verifiedByDomain, activeClaims);
}

/** Production ingest/revocation handler for POST /_ingest/merchant-offers (guarded by INGEST_TOKEN in router.ts).
 *  Verifies manifests fail-closed against live D1 active store_claims before writing to KV; deletes KV on action="delete". */
export async function handleMerchantOffersIngest(
  body: unknown,
  env: { DB: D1Database; KV: KVNamespace },
  nowMs = Date.now(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { ok: false, error: { code: "bad_body", message: "JSON object body required" } } };
  }
  const req = body as { action?: unknown; domain?: unknown; manifest?: unknown };
  const action = typeof req.action === "string" ? req.action.trim().toLowerCase() : "";
  if (action !== "put" && action !== "delete") {
    return { status: 400, body: { ok: false, error: { code: "bad_action", message: "action must be put or delete" } } };
  }
  const domNorm = normalizeSubmitDomain(typeof req.domain === "string" ? req.domain : "");
  if (!domNorm.ok) {
    return { status: 400, body: { ok: false, error: { code: "bad_domain", message: "valid registrable domain required" } } };
  }
  const kvKey = `${MERCHANT_OFFERS_KV_PREFIX}${domNorm.domain}`;

  if (action === "delete") {
    await env.KV.delete(kvKey);
    return { status: 200, body: { ok: true, action: "deleted", domain: domNorm.domain } };
  }

  const rawManifest =
    typeof req.manifest === "string"
      ? req.manifest
      : req.manifest && typeof req.manifest === "object"
        ? JSON.stringify(req.manifest)
        : "";
  if (!rawManifest) {
    return { status: 400, body: { ok: false, error: { code: "missing_manifest", message: "manifest string or object required for put" } } };
  }

  const activeClaims = await loadActiveClaimsByDomain(env.DB, [domNorm.domain]);
  const pubkeys = activeClaims.get(domNorm.domain) ?? new Set<string>();
  const verified = verifyMerchantOffersManifest(rawManifest, domNorm.domain, pubkeys, nowMs);
  if (!verified.ok) {
    return { status: 422, body: { ok: false, error: { code: verified.code, message: verified.message } } };
  }

  await env.KV.put(kvKey, rawManifest);
  return {
    status: 200,
    body: {
      ok: true,
      action: "stored",
      domain: domNorm.domain,
      count: verified.offers.length,
      signed_by: verified.pubkey,
      payload_sha256: verified.payload_sha256,
    },
  };
}
