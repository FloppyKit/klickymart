/** GO-KM-ARB-2: stateless ruling-only arbitration verify + unsigned templates.
 * Zero D1 reads of catalog tables. The only store touch is the existing rate_limits table.
 * Never caches. Never signs. Never treats status alone as bound. */
import {
  authenticateEvent,
  classifyArbiterTags,
  parseArbiterProfileEvent,
  parseArbiterRulingEvent,
  parseDisputeEvent,
  verifyArbitrationThread,
  ARBITRATION_MAX_EVENTS,
  ARBITRATION_RAIL,
  ARBITRATION_THREAD_MAX_BYTES,
  type ArbitrationBinding,
  type ArbitrationDispute,
} from "../../../packages/protocol/src/arbitration";
import {
  NOSTR_KIND_ARBITER_PROFILE,
  NOSTR_KIND_ARBITER_RULING,
  NOSTR_KIND_DISPUTE,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_NEED,
} from "../../../packages/protocol/src/kinds";
import { nostrEventId, verifyNostrEvent as verifyProtocolEvent, type NostrEvent } from "../../../packages/protocol/src/verify";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { FACILITATOR_PUBKEY } from "./facilitate";
import { DEFAULT_CRAWLER_PUBKEY_HEX } from "./crawler-pubkey";
import { SITE_ZAP_PUBKEY_HEX_DEFAULT } from "./checkout-quotes";
import { CUSTODIAL_ZAPPER_KEYS } from "./tips";
import { npubToHex } from "./trust-tier";
import { ipHash } from "./submissions";
import { takeAll } from "./ratelimit";
import "./nostr-verify";

export const ARBITRATION_BODY_MAX = 32 * 1024;
export const ARBITRATION_RATE_PER_IP_HOUR = 30;
export const ARBITRATION_DISCLAIMER = "KlickyMart never holds funds, does not verify, endorse, or supervise arbiters, and rulings never affect ranking. Check arbiter_pubkey against your own NIP-51 kind 30000 list locally.";
export const UNTRUSTED_ARBITER_WARNING = "WARNING: explicit_untrusted_override — this fulfiller arbiter tag names an arbiter that is NOT in fulfiller_trusted_arbiters. Never echo a buyer's 420 arbiter tag onto a 421 unless you personally trust that pubkey. KlickyMart does not verify, endorse, or supervise this arbiter, and this tag does not move rank.";
export const RULING_SIGNING_WARNING = "Shopping agents MUST NEVER sign a kind 1425 ruling unless this process is running as the designated arbiter key itself. The worker NEVER signs any event.";

const HEX64 = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SPLIT_PCT_RE = /^[1-9][0-9]?$/;
const REASONS = new Set(["non_delivery", "not_as_described", "non_payment", "other"]);
const VERDICTS = new Set(["requester", "fulfiller", "split", "dismissed"]);
const BROAD_SECRET_RE = /nsec1|ncryptsec/i;
const SECRET_KEY_FIELDS = new Set(["nsec", "privkey", "seckey", "sk", "secret_key", "private_key"]);
const EVENT_SECRET_KEY_FIELDS = new Set(["nsec", "privkey", "seckey"]);
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const STRICT_SECRET_TOKEN = /nsec1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{6,}|ncryptsec1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{6,}|NSEC1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{6,}|NCRYPTSEC1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{6,}/g;

export function arbitrationEnabled(env: { KM_ARBITRATION_ENABLED?: string }): boolean {
  return env.KM_ARBITRATION_ENABLED === "1";
}

export function arbitrationHeaders(): Record<string, string> {
  return {
    "Cache-Control": "private, no-store",
    "CDN-Cache-Control": "no-store",
    "Vary": "Origin",
    "Access-Control-Allow-Origin": "*",
  };
}

export interface OperatorEnv {
  CRAWLER_PUBKEY_HEX?: string;
  SITE_ZAP_PUBKEY_HEX?: string;
  CUSTODIAL_ZAPPER_KEYS?: string;
  KM_TRUST_SEED_NPUB?: string;
  KM_RESULT_SK_HEX?: string;
}

function resultSigningPubkey(skHex: string | undefined): string | null {
  if (!skHex || !/^[0-9a-fA-F]{64}$/.test(skHex.trim())) return null;
  try {
    return bytesToHex(secp.schnorr.getPublicKey(hexToBytes(skHex.trim().toLowerCase())));
  } catch {
    return null;
  }
}

/** Deduped lowercase 64-hex operator keys. Always pass the result into verifyArbitrationThread (N5).
 *  Includes the result-signing pubkey when KM_RESULT_SK_HEX is set, plus env custodial zapper keys. */
export function excludedOperatorPubkeys(env: OperatorEnv, extra: readonly (string | null | undefined)[] = []): string[] {
  const raw: unknown[] = [
    FACILITATOR_PUBKEY,
    DEFAULT_CRAWLER_PUBKEY_HEX,
    env.CRAWLER_PUBKEY_HEX,
    SITE_ZAP_PUBKEY_HEX_DEFAULT,
    env.SITE_ZAP_PUBKEY_HEX,
    ...CUSTODIAL_ZAPPER_KEYS,
    ...(env.CUSTODIAL_ZAPPER_KEYS ?? "").split(","),
    resultSigningPubkey(env.KM_RESULT_SK_HEX),
    npubToHex(env.KM_TRUST_SEED_NPUB),
    ...extra,
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of raw) {
    if (typeof key !== "string") continue;
    const norm = key.trim().toLowerCase();
    if (!HEX64.test(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= BECH32_GEN[i]!;
  }
  return chk >>> 0;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits(data: readonly number[], from: number, to: number, pad: boolean): Uint8Array | null {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << to) - 1;
  const out: number[] = [];
  for (const value of data) {
    if (value < 0 || value >> from !== 0) return null;
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
    return null;
  }
  return Uint8Array.from(out);
}

/** Strict bech32 (not bech32m). Mixed case is rejected. Length limit is not the BIP-173 90-char cap (ncryptsec exceeds it). */
function decodeBech32(addr: string): { hrp: string; bytes: Uint8Array } | null {
  if (addr.length < 8 || addr.length > 1024) return null;
  const lower = addr.toLowerCase();
  if (addr !== lower && addr !== addr.toUpperCase()) return null;
  const sep = lower.lastIndexOf("1");
  if (sep < 1 || sep + 7 > lower.length) return null;
  const hrp = lower.slice(0, sep);
  if (!/^[a-z]+$/.test(hrp)) return null;
  const data: number[] = [];
  for (let i = sep + 1; i < lower.length; i++) {
    const d = BECH32_CHARSET.indexOf(lower.charAt(i));
    if (d < 0) return null;
    data.push(d);
  }
  if (bech32Polymod([...bech32HrpExpand(hrp), ...data]) !== 1) return null;
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  if (!bytes) return null;
  return { hrp, bytes };
}

function stringHasStrictSecret(s: string): boolean {
  STRICT_SECRET_TOKEN.lastIndex = 0;
  for (const match of s.matchAll(STRICT_SECRET_TOKEN)) {
    const decoded = decodeBech32(match[0]);
    if (!decoded) continue;
    if (decoded.hrp === "nsec" && decoded.bytes.length === 32) return true;
    if (decoded.hrp === "ncryptsec" && decoded.bytes.length > 0) return true;
  }
  return false;
}

function walk(value: unknown, depth: number, onKey: (k: string) => boolean, onString: (s: string) => boolean): boolean {
  if (depth > 12) return false;
  if (typeof value === "string") return onString(value);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((v) => walk(v, depth + 1, onKey, onString));
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (onKey(k) || walk(k, depth + 1, onKey, onString) || walk(v, depth + 1, onKey, onString)) return true;
  }
  return false;
}

/** Broad /nsec1|ncryptsec/i plus secret-key field names. Used only outside the events array. */
export function nonEventsHaveSecret(value: unknown): boolean {
  return walk(value, 0, (k) => SECRET_KEY_FIELDS.has(k), (s) => BROAD_SECRET_RE.test(s));
}

/** Inside events: secret object keys, or a checksum-valid nsec1 (32-byte payload) / ncryptsec1. Loose "nsec1" text does not match. */
export function eventHasDroppableSecret(value: unknown): boolean {
  return walk(value, 0, (k) => EVENT_SECRET_KEY_FIELDS.has(k), stringHasStrictSecret);
}

/** @deprecated use nonEventsHaveSecret / eventHasDroppableSecret. Kept so callers do not treat loose event text as a whole-request secret. */
export function payloadHasSecret(value: unknown): boolean {
  return nonEventsHaveSecret(value);
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).byteLength;
}

export interface VerifyCtx {
  db?: D1Database;
  salt: string;
  ip: string | null;
  productionSaltMissing: boolean;
  excludedOperatorPubkeys: readonly string[];
  now?: number;
}

export interface ArbitrationHttpResult {
  status: number;
  body: Record<string, unknown>;
}

function fail(status: number, error: string, extra: Record<string, unknown> = {}): ArbitrationHttpResult {
  return { status, body: { ok: false, error, disclaimer: ARBITRATION_DISCLAIMER, ...extra } };
}

export async function takeArbitrationVerify(ctx: VerifyCtx): Promise<ArbitrationHttpResult | null> {
  if (ctx.productionSaltMissing) return fail(503, "not_configured", { message: "rate-limit salt (SUBMIT_SALT) not configured" });
  if (!ctx.db) return fail(503, "unavailable", { message: "rate limiter unavailable" });
  const now = ctx.now ?? Date.now();
  const bucket = ipHash(ctx.ip, ctx.salt, now) ?? "noip";
  const hour = Math.floor(now / 1000 / 3600);
  try {
    const hit = await takeAll(ctx.db, [{ k: `arb:ip:${bucket}:${hour}`, limit: ARBITRATION_RATE_PER_IP_HOUR, ttlS: 7200 }], Math.floor(now / 1000));
    if (hit) return fail(429, "rate_limited", { message: "arbitration verify rate limited (30/hour per network)" });
  } catch {
    return fail(503, "unavailable", { message: "rate limiter unavailable" });
  }
  return null;
}

function eventIdOf(ev: unknown): string | null {
  if (!ev || typeof ev !== "object") return null;
  const id = (ev as { id?: unknown }).id;
  if (typeof id !== "string") return null;
  const norm = id.trim().toLowerCase();
  return HEX64.test(norm) ? norm : null;
}

function canonHexToken(s: string): string {
  const t = s.trim();
  return /^[0-9a-f]{64}$/i.test(t) || /^[0-9a-f]{128}$/i.test(t) ? t.toLowerCase() : s;
}

/** Lowercase id, pubkey, sig, and 64/128-hex tag values before the protocol's strict HEX checks. */
export function canonicalizeEvent(ev: unknown): unknown {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return ev;
  const src = ev as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  for (const key of ["id", "pubkey", "sig"]) {
    if (typeof out[key] === "string") out[key] = canonHexToken(out[key] as string);
  }
  if (Array.isArray(src.tags)) {
    out.tags = src.tags.map((tag) => Array.isArray(tag) ? tag.map((part) => typeof part === "string" ? canonHexToken(part) : part) : tag);
  }
  return out;
}

/** Sync, memoized by event id, strict boolean. A Promise or other truthy value cannot pass. */
export function memoizeById(verify: (ev: NostrEvent) => boolean): (ev: NostrEvent) => boolean {
  const cache = new Map<string, boolean>();
  return (ev) => {
    const hit = cache.get(ev.id);
    if (hit !== undefined) return hit;
    const ok = verify(ev) === true;
    cache.set(ev.id, ok);
    return ok;
  };
}

export function createMemoizedVerifySignature(): (ev: NostrEvent) => boolean {
  return memoizeById((ev) => verifyProtocolEvent(ev).ok === true);
}

export interface SplitEvents {
  valid: unknown[];
  invalid_signature_ids: string[];
  dropped_events: { id: string | null; reason: "contains_secret" }[];
}

/** Drop strict secrets per event. Canonicalize hex. Protocol authentication failures join invalid_signature_ids. */
export function splitSignedEvents(events: readonly unknown[], verifySignature: (ev: NostrEvent) => boolean): SplitEvents {
  const valid: unknown[] = [];
  const invalid: string[] = [];
  const dropped: SplitEvents["dropped_events"] = [];
  for (const raw of events) {
    if (eventHasDroppableSecret(raw)) {
      dropped.push({ id: eventIdOf(raw), reason: "contains_secret" });
      continue;
    }
    const ev = canonicalizeEvent(raw);
    const id = eventIdOf(ev);
    const authed = authenticateEvent(ev, verifySignature);
    if (!authed) {
      if (id) invalid.push(id);
      continue;
    }
    valid.push(ev);
  }
  return { valid, invalid_signature_ids: invalid, dropped_events: dropped };
}

function sanitizeDispute(d: ArbitrationDispute): Record<string, unknown> {
  const hash = d.evidence_hash;
  return {
    id: d.id,
    pubkey: d.pubkey,
    stage: d.stage,
    reason: d.reason,
    created_at: d.created_at,
    evidence_hash: hash,
    evidence_hashes: hash ? [hash] : [],
    references_dispute: d.references_dispute,
    error: d.error,
  };
}

function sanitizeBinding(b: ArbitrationBinding): Record<string, unknown> {
  const copy = { ...(b as unknown as Record<string, unknown>) };
  copy.disputes = b.disputes.map(sanitizeDispute);
  delete copy.content;
  return copy;
}

function canonTarget(v: unknown): { ok: true; value?: string } | { ok: false } {
  if (v === undefined) return { ok: true };
  if (typeof v !== "string") return { ok: false };
  const s = v.trim().toLowerCase();
  return HEX64.test(s) ? { ok: true, value: s } : { ok: false };
}

/** Same pipeline as POST /arbitration/verify. Callers must already know the feature is on. */
export async function verifyArbitrationRequest(input: unknown, ctx: VerifyCtx, rawBytes?: number): Promise<ArbitrationHttpResult> {
  if (rawBytes !== undefined && rawBytes > ARBITRATION_BODY_MAX) return fail(413, "too_large");
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail(400, "bad_body", { message: "body must be a JSON object" });
  const rec = input as Record<string, unknown>;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) if (k !== "events") rest[k] = v;
  if (nonEventsHaveSecret(rest)) return fail(400, "secret_sent", { message: "never send a secret key" });
  const events = rec.events;
  if (!Array.isArray(events)) return fail(400, "bad_body", { message: "events must be an array" });
  if (events.length < 1) return fail(400, "too_few_events", { message: "events must contain 1 to 16 signed events" });
  if (events.length > ARBITRATION_MAX_EVENTS) return fail(400, "too_many_events", { message: "events must contain 1 to 16 signed events" });
  const targetNeed = canonTarget(rec.target_need_id);
  const targetFul = canonTarget(rec.target_fulfillment_id);
  if (!targetNeed.ok || !targetFul.ok) return fail(400, "malformed_target");
  const limited = await takeArbitrationVerify(ctx);
  if (limited) return limited;
  const verifySignature = createMemoizedVerifySignature();
  const { valid, invalid_signature_ids, dropped_events } = splitSignedEvents(events, verifySignature);
  const nowS = Math.floor((ctx.now ?? Date.now()) / 1000);
  if (valid.length === 0) {
    return {
      status: 200,
      body: {
        ok: false,
        error: "no_valid_events",
        bound: false,
        status: "none",
        bindings: [],
        invalid_signature_ids,
        dropped_events,
        disclaimer: ARBITRATION_DISCLAIMER,
      },
    };
  }
  const result = verifyArbitrationThread({
    events: valid,
    targetNeedId: targetNeed.value,
    targetFulfillmentId: targetFul.value,
    excludedOperatorPubkeys: ctx.excludedOperatorPubkeys,
    nowS,
    verifySignature,
  });
  const top = sanitizeBinding(result);
  return {
    status: 200,
    body: {
      ok: true,
      ...top,
      bindings: result.bindings.map(sanitizeBinding),
      invalid_signature_ids,
      dropped_events,
      disclaimer: ARBITRATION_DISCLAIMER,
    },
  };
}

export async function verifyArbitrationHttp(raw: string, ctx: VerifyCtx): Promise<ArbitrationHttpResult> {
  const n = byteLength(raw);
  if (n > ARBITRATION_BODY_MAX) return fail(413, "too_large");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return fail(400, "bad_body", { message: "body must be JSON" }); }
  return verifyArbitrationRequest(parsed, ctx, n);
}

const RAW_EVIDENCE_KEYS = new Set(["evidence", "evidence_text", "evidence_plaintext", "proof_text", "raw_evidence", "plaintext", "evidence_body"]);

function badBuild(error: string, message: string): { status: number; body: Record<string, unknown> } {
  return { status: 400, body: { ok: false, error, message, signed_by_worker: false, disclaimer: ARBITRATION_DISCLAIMER } };
}

function hexField(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return HEX64.test(s) ? s : null;
}

function isOperator(pk: string, excluded: readonly string[]): boolean {
  return excluded.includes(pk);
}

const PROBE_PUBKEY = "11".repeat(32);

function builderArgsHaveSecret(args: Record<string, unknown>): boolean {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (k !== "thread_events") rest[k] = v;
  if (nonEventsHaveSecret(rest)) return true;
  return args.thread_events !== undefined && eventHasDroppableSecret(args.thread_events);
}

function rejectExpiration(args: Record<string, unknown>): { status: number; body: Record<string, unknown> } | null {
  if (args.expiration !== undefined || args.nip40 !== undefined) {
    return badBuild("forbidden_tag", "NIP-40 expiration is not allowed on arbitration events");
  }
  return null;
}

function probeEvent(kind: number, content: string, tags: string[][], pubkey = PROBE_PUBKEY): NostrEvent {
  const created_at = 1_700_000_000;
  const base = { pubkey, created_at, kind, tags, content };
  return { ...base, id: nostrEventId(base), sig: "0".repeat(128) };
}

function templateVerifier(probeId: string): (ev: NostrEvent) => boolean {
  return (ev) => (ev.id === probeId ? true : verifyProtocolEvent(ev).ok === true);
}

/** Unsigned template. bound is always false: stage/status is not a verification result. */
function unsignedOk(body: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
  return {
    status: 200,
    body: {
      ...body,
      unsigned: true,
      signed_by_worker: false,
      bound: false,
      disclaimer: ARBITRATION_DISCLAIMER,
    },
  };
}

/** Unsigned templates only. The worker never signs. Fulfiller tags refuse an arbiter echo unless trusted or explicitly overridden.
 *  Outputs are accepted only after packages/protocol parsers (not JSON schema) accept them. status is never treated as bound. */
export function buildArbitrationEvent(args: Record<string, unknown>, excluded: readonly string[]): { status: number; body: Record<string, unknown> } {
  if (builderArgsHaveSecret(args)) return badBuild("secret_sent", "Never send a secret key, nsec, or ncryptsec.");
  if (args.sign === true) return badBuild("worker_never_signs", "KlickyMart never signs arbitration events.");
  const expired = rejectExpiration(args);
  if (expired) return expired;
  for (const key of Object.keys(args)) {
    if (!RAW_EVIDENCE_KEYS.has(key)) continue;
    const v = args[key];
    if (typeof v === "string" && HEX64.test(v.trim().toLowerCase())) continue;
    return badBuild("raw_evidence", "Send only 64-lowercase-hex evidence_hash or evidence_hashes, never evidence plaintext.");
  }
  const type = args.type;
  const arbiter = hexField(args.arbiter_pubkey);
  if (arbiter && isOperator(arbiter, excluded)) return badBuild("operator_key", "KlickyMart operator keys cannot be named as arbiter.");
  if (type === "arbiter_tag") {
    const role = args.role;
    if (role !== "requester" && role !== "fulfiller") return badBuild("bad_param", "role must be requester or fulfiller");
    if (!arbiter) return badBuild("bad_param", "arbiter_pubkey must be 64 lowercase hex");
    const slug = typeof args.slug === "string" ? args.slug : "";
    const pinned = hexField(args.pinned_profile_event_id);
    const rail = args.rail === undefined ? ARBITRATION_RAIL : args.rail;
    if (rail !== ARBITRATION_RAIL) return badBuild("bad_param", "rail must be ruling-only");
    if (!SLUG_RE.test(slug) || !pinned) return badBuild("bad_param", "slug and pinned_profile_event_id must match the arbiter tag rules");
    let warning: string | undefined;
    if (role === "fulfiller") {
      const list = Array.isArray(args.fulfiller_trusted_arbiters)
        ? args.fulfiller_trusted_arbiters.map((x) => (typeof x === "string" ? x.trim().toLowerCase() : "")).filter((x) => HEX64.test(x))
        : [];
      const trusted = list.includes(arbiter);
      if (!trusted && args.explicit_untrusted_override !== true) {
        return badBuild("arbiter_not_in_fulfiller_trust_list", "Refusing to echo an arbiter onto a fulfiller 421 unless arbiter_pubkey is in fulfiller_trusted_arbiters, or explicit_untrusted_override is true.");
      }
      if (!trusted) warning = UNTRUSTED_ARBITER_WARNING;
    }
    const tag = ["arbiter", arbiter, ARBITRATION_RAIL, slug, pinned];
    const classified = classifyArbiterTags([tag]);
    if (classified.status !== "ok") return badBuild("malformed_arbiter_tag", "protocol classifyArbiterTags rejected the tag");
    return unsignedOk({
      ok: true,
      type: "arbiter_tag",
      role,
      arbiter_tag: tag,
      ...(warning ? { warning } : {}),
      note: "Unsigned tag. Attach it yourself to a kind 420 (requester) or 421 (fulfiller) that you sign locally. KlickyMart never signs this and never publishes it. This is not a verification result: bound is false until you verify a signed thread.",
    });
  }
  if (type === "arbiter_profile") {
    const slug = typeof args.slug === "string" ? args.slug : "";
    const name = typeof args.name === "string" ? args.name : "";
    const summary = typeof args.summary === "string" ? args.summary : "";
    const fee = typeof args.fee_policy === "string" ? args.fee_policy : "";
    const sla = args.sla_hours;
    if (!SLUG_RE.test(slug)) return badBuild("bad_param", "profile d tag must be one slug");
    if (typeof name !== "string" || typeof summary !== "string" || typeof fee !== "string") return badBuild("bad_param", "profile fields must be strings");
    if (typeof sla !== "number" || !Number.isInteger(sla)) return badBuild("bad_param", "sla_hours must be an integer 1..168");
    const pubkey = hexField(args.pubkey);
    if (pubkey && isOperator(pubkey, excluded)) return badBuild("operator_key", "KlickyMart operator keys cannot publish arbiter profiles");
    const unsigned_event = {
      kind: NOSTR_KIND_ARBITER_PROFILE,
      content: JSON.stringify({ name, summary, rails: [ARBITRATION_RAIL], fee_policy: fee, sla_hours: sla }),
      tags: [["d", slug], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"]],
    };
    const probe = probeEvent(unsigned_event.kind, unsigned_event.content, unsigned_event.tags, pubkey ?? PROBE_PUBKEY);
    const parsed = parseArbiterProfileEvent(probe, { verifySignature: templateVerifier(probe.id), excludedOperatorPubkeys: excluded });
    if (!parsed.ok) return badBuild(parsed.code, parsed.message);
    return unsignedOk({
      ok: true,
      type: "arbiter_profile",
      unsigned_event,
      note: "Unsigned kind 30424. Sign it with the arbiter key itself. KlickyMart never signs or publishes it. Parser-checked (code points, bidi, URL, <>). bound is false; this is not a verification result.",
    });
  }
  if (type === "dispute") {
    if (!arbiter) return badBuild("bad_param", "arbiter_pubkey must be 64 lowercase hex");
    const need = hexField(args.need_id);
    const ful = hexField(args.fulfillment_id);
    const stage = args.stage;
    const reason = args.reason;
    if (!need || !ful) return badBuild("bad_param", "need_id and fulfillment_id must be 64 lowercase hex");
    if (stage !== "escalated" && stage !== "withdrawn") return badBuild("bad_param", "stage must be escalated or withdrawn");
    if (typeof reason !== "string" || !REASONS.has(reason)) return badBuild("bad_param", "reason is not a v1 enum");
    const content = args.content === undefined ? "" : args.content;
    if (typeof content !== "string") return badBuild("bad_param", "dispute content must be a string");
    let evidence: string | null = null;
    if (args.evidence_hash !== undefined) {
      evidence = hexField(args.evidence_hash);
      if (!evidence) return badBuild("raw_evidence", "evidence_hash must be 64 lowercase hex");
    }
    const tags: string[][] = [
      ["e", need, "", "need"],
      ["e", ful, "", "fulfillment"],
      ["p", arbiter, "", "arbiter"],
      ["stage", stage],
      ["reason", reason],
      ["L", "klickymart"],
      ["l", "dispute", "klickymart"],
    ];
    if (stage === "withdrawn") {
      const ref = hexField(args.references_dispute);
      if (!ref) return badBuild("bad_param", "withdrawal must reference the escalated dispute");
      tags.splice(2, 0, ["e", ref, "", "dispute"]);
    } else if (args.references_dispute !== undefined) {
      return badBuild("bad_param", "escalated disputes must not reference another dispute");
    }
    if (evidence) tags.push(["evidence_hash", evidence]);
    if (args.thread_events !== undefined) {
      if (!Array.isArray(args.thread_events) || args.thread_events.length !== 2) return badBuild("bad_param", "thread_events must be [420, 421]");
      const encoded = encodeThread(args.thread_events);
      if (!encoded) return badBuild("bad_param", "thread_events must encode within 16 KiB");
      tags.push(["thread", encoded]);
    }
    if (tags.some((t) => t[0] === "expiration")) return badBuild("forbidden_tag", "disputes cannot carry a NIP-40 expiration tag");
    const unsigned_event = { kind: NOSTR_KIND_DISPUTE, content, tags };
    const probe = probeEvent(unsigned_event.kind, unsigned_event.content, unsigned_event.tags);
    const parsed = parseDisputeEvent(probe, { verifySignature: templateVerifier(probe.id), excludedOperatorPubkeys: excluded });
    if (!parsed.ok) return badBuild(parsed.code, parsed.message);
    if (args.thread_events !== undefined) {
      const embedded = parsed.value.embedded;
      if (!embedded || embedded.need.kind !== NOSTR_KIND_NEED || embedded.fulfillment.kind !== NOSTR_KIND_FULFILLMENT) {
        return badBuild("bad_thread", "thread_events must be signed kind 420 and 421");
      }
      if (embedded.need.id !== need || embedded.fulfillment.id !== ful) {
        return badBuild("bad_thread", "thread_events ids must match need_id and fulfillment_id");
      }
    }
    return unsignedOk({
      ok: true,
      type: "dispute",
      unsigned_event,
      note: "Unsigned kind 1424. Sign it with the filing party's key. KlickyMart never signs or publishes it. status on a later verify is not consent and is not bound: read bound and error.",
    });
  }
  if (type === "ruling") {
    const need = hexField(args.need_id);
    const ful = hexField(args.fulfillment_id);
    const dispute = hexField(args.dispute_id);
    const requester = hexField(args.requester);
    const fulfiller = hexField(args.fulfiller);
    const verdict = args.verdict;
    if (!need || !ful || !dispute || !requester || !fulfiller) return badBuild("bad_param", "ruling ids must be 64 lowercase hex");
    if (typeof verdict !== "string" || !VERDICTS.has(verdict)) return badBuild("bad_param", "verdict must be requester, fulfiller, split, or dismissed");
    const rationale = args.rationale;
    if (typeof rationale !== "string") return badBuild("bad_param", "rationale must be a string");
    const tags: string[][] = [
      ["e", need, "", "need"],
      ["e", ful, "", "fulfillment"],
      ["e", dispute, "", "dispute"],
      ["p", requester, "", "requester"],
      ["p", fulfiller, "", "fulfiller"],
      ["rail", ARBITRATION_RAIL],
      ["verdict", verdict],
      ["L", "klickymart"],
      ["l", "arbiter-ruling", "klickymart"],
    ];
    if (verdict === "split") {
      const pct = typeof args.split_pct_requester === "string" ? args.split_pct_requester : "";
      if (!SPLIT_PCT_RE.test(pct)) return badBuild("bad_param", "split requires split_pct_requester 1..99");
      tags.push(["split_pct_requester", pct]);
    } else if (args.split_pct_requester !== undefined) {
      return badBuild("bad_param", "split_pct_requester is forbidden unless verdict is split");
    }
    const hashes = args.evidence_hashes === undefined ? [] : args.evidence_hashes;
    if (!Array.isArray(hashes) || hashes.length > 4) return badBuild("raw_evidence", "evidence_hashes must be 0..4 lowercase 64-hex digests");
    for (const h of hashes) {
      const hex = hexField(h);
      if (!hex) return badBuild("raw_evidence", "evidence_hashes must be 64 lowercase hex, never plaintext");
      tags.push(["evidence_hash", hex]);
    }
    if (tags.some((t) => t[0] === "expiration")) return badBuild("forbidden_tag", "rulings cannot carry a NIP-40 expiration tag");
    const unsigned_event = { kind: NOSTR_KIND_ARBITER_RULING, content: rationale, tags };
    const probe = probeEvent(unsigned_event.kind, unsigned_event.content, unsigned_event.tags);
    const parsed = parseArbiterRulingEvent(probe, { verifySignature: templateVerifier(probe.id), excludedOperatorPubkeys: excluded });
    if (!parsed.ok) return badBuild(parsed.code, parsed.message);
    return unsignedOk({
      ok: true,
      type: "ruling",
      unsigned_event,
      warning: RULING_SIGNING_WARNING,
      note: RULING_SIGNING_WARNING + " bound is false on this template; a later status is not consent.",
    });
  }
  return badBuild("bad_param", "type must be arbiter_tag, arbiter_profile, dispute, or ruling");
}

function encodeThread(events: unknown[]): string | null {
  const text = JSON.stringify(events);
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > ARBITRATION_THREAD_MAX_BYTES) return null;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
