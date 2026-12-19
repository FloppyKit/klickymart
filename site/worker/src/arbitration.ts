/** GO-KM-ARB-2: stateless ruling-only arbitration verify + unsigned templates.
 * Zero D1 reads of catalog tables. The only store touch is the existing rate_limits table.
 * Never caches. Never signs. Never treats status alone as bound. */
import { verifyArbitrationThread, ARBITRATION_MAX_EVENTS, ARBITRATION_RAIL, type ArbitrationBinding, type ArbitrationDispute } from "../../../packages/protocol/src/arbitration";
import { NOSTR_KIND_ARBITER_PROFILE, NOSTR_KIND_ARBITER_RULING, NOSTR_KIND_DISPUTE } from "../../../packages/protocol/src/kinds";
import { FACILITATOR_PUBKEY } from "./facilitate";
import { DEFAULT_CRAWLER_PUBKEY_HEX } from "./crawler-pubkey";
import { SITE_ZAP_PUBKEY_HEX_DEFAULT } from "./checkout-quotes";
import { CUSTODIAL_ZAPPER_KEYS } from "./tips";
import { npubToHex } from "./trust-tier";
import { ipHash } from "./submissions";
import { takeAll } from "./ratelimit";
import { verifyNostrEvent } from "./nostr-verify";
import type { NostrEventLine } from "./nostr-record-source";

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
const SECRET_KEY_RE = /"(?:nsec|privkey|seckey)"/i;
const SECRET_TEXT_RE = /nsec1|ncryptsec/i;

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
}

/** Deduped lowercase 64-hex operator keys. Always pass the result into verifyArbitrationThread (N5). */
export function excludedOperatorPubkeys(env: OperatorEnv, extra: readonly (string | null | undefined)[] = []): string[] {
  const raw: unknown[] = [
    FACILITATOR_PUBKEY,
    DEFAULT_CRAWLER_PUBKEY_HEX,
    env.CRAWLER_PUBKEY_HEX,
    SITE_ZAP_PUBKEY_HEX_DEFAULT,
    env.SITE_ZAP_PUBKEY_HEX,
    ...CUSTODIAL_ZAPPER_KEYS,
    ...(env.CUSTODIAL_ZAPPER_KEYS ?? "").split(","),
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

export function payloadHasSecret(value: unknown): boolean {
  if (typeof value === "string") return SECRET_TEXT_RE.test(value) || SECRET_KEY_RE.test(value);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(payloadHasSecret);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "nsec" || k === "privkey" || k === "seckey" || k === "sk" || k === "secret_key" || k === "private_key") return true;
    if (payloadHasSecret(v)) return true;
  }
  return false;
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
  return typeof id === "string" && HEX64.test(id) ? id : null;
}

/** NIP-01 id + BIP-340 via the worker verifier. Invalid events are listed, never passed to the thread verifier. */
export function splitSignedEvents(events: readonly unknown[]): { valid: unknown[]; invalid_signature_ids: string[] } {
  const valid: unknown[] = [];
  const invalid: string[] = [];
  for (const ev of events) {
    const id = eventIdOf(ev);
    const line = ev as NostrEventLine;
    const kind = line && typeof line === "object" ? line.kind : undefined;
    if (typeof kind !== "number" || !line || typeof line !== "object" || !line.id || !HEX64.test(line.id) || !line.pubkey || !HEX64.test(line.pubkey) || !line.sig || !/^[0-9a-f]{128}$/.test(line.sig)) {
      if (id) invalid.push(id);
      continue;
    }
    const v = verifyNostrEvent(line, kind);
    if (!v.ok) {
      if (id) invalid.push(id);
      continue;
    }
    valid.push(ev);
  }
  return { valid, invalid_signature_ids: invalid };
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

/** Same pipeline as POST /arbitration/verify. Callers must already know the feature is on. */
export async function verifyArbitrationRequest(input: unknown, ctx: VerifyCtx, rawBytes?: number): Promise<ArbitrationHttpResult> {
  if (rawBytes !== undefined && rawBytes > ARBITRATION_BODY_MAX) return fail(413, "too_large");
  if (payloadHasSecret(input)) return fail(400, "secret_sent", { message: "never send a secret key" });
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail(400, "bad_body", { message: "body must be a JSON object" });
  const rec = input as Record<string, unknown>;
  const events = rec.events;
  if (!Array.isArray(events)) return fail(400, "bad_body", { message: "events must be an array" });
  if (events.length < 1) return fail(400, "too_few_events", { message: "events must contain 1 to 16 signed events" });
  if (events.length > ARBITRATION_MAX_EVENTS) return fail(400, "too_many_events", { message: "events must contain 1 to 16 signed events" });
  const targetNeed = rec.target_need_id;
  const targetFul = rec.target_fulfillment_id;
  if (targetNeed !== undefined && (typeof targetNeed !== "string" || !HEX64.test(targetNeed))) return fail(400, "malformed_target");
  if (targetFul !== undefined && (typeof targetFul !== "string" || !HEX64.test(targetFul))) return fail(400, "malformed_target");
  const limited = await takeArbitrationVerify(ctx);
  if (limited) return limited;
  const { valid, invalid_signature_ids } = splitSignedEvents(events);
  const result = verifyArbitrationThread({
    events: valid,
    targetNeedId: typeof targetNeed === "string" ? targetNeed : undefined,
    targetFulfillmentId: typeof targetFul === "string" ? targetFul : undefined,
    excludedOperatorPubkeys: ctx.excludedOperatorPubkeys,
  });
  const top = sanitizeBinding(result);
  return {
    status: 200,
    body: {
      ok: true,
      ...top,
      bindings: result.bindings.map(sanitizeBinding),
      invalid_signature_ids,
      disclaimer: ARBITRATION_DISCLAIMER,
    },
  };
}

export async function verifyArbitrationHttp(raw: string, ctx: VerifyCtx): Promise<ArbitrationHttpResult> {
  const n = byteLength(raw);
  if (n > ARBITRATION_BODY_MAX) return fail(413, "too_large");
  if (SECRET_TEXT_RE.test(raw) || SECRET_KEY_RE.test(raw)) return fail(400, "secret_sent", { message: "never send a secret key" });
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

/** Unsigned templates only. The worker never signs. Fulfiller tags refuse an arbiter echo unless trusted or explicitly overridden. */
export function buildArbitrationEvent(args: Record<string, unknown>, excluded: readonly string[]): { status: number; body: Record<string, unknown> } {
  if (payloadHasSecret(args)) return badBuild("secret_sent", "Never send a secret key, nsec, or ncryptsec.");
  if (args.sign === true) return badBuild("worker_never_signs", "KlickyMart never signs arbitration events.");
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
    return {
      status: 200,
      body: {
        ok: true,
        type: "arbiter_tag",
        role,
        arbiter_tag: tag,
        unsigned: true,
        signed_by_worker: false,
        ...(warning ? { warning } : {}),
        note: "Unsigned tag. Attach it yourself to a kind 420 (requester) or 421 (fulfiller) that you sign locally. KlickyMart never signs this and never publishes it.",
        disclaimer: ARBITRATION_DISCLAIMER,
      },
    };
  }
  if (type === "arbiter_profile") {
    const slug = typeof args.slug === "string" ? args.slug : "";
    const name = typeof args.name === "string" ? args.name : "";
    const summary = typeof args.summary === "string" ? args.summary : "";
    const fee = typeof args.fee_policy === "string" ? args.fee_policy : "";
    const sla = args.sla_hours;
    if (!SLUG_RE.test(slug)) return badBuild("bad_param", "profile d tag must be one slug");
    if (!name || name.length > 80 || /[<>]/.test(name) || /https?:\/\//i.test(name)) return badBuild("bad_param", "name must be 1..80 chars without <> or URLs");
    if (!summary || summary.length > 280 || /[<>]/.test(summary) || /https?:\/\//i.test(summary)) return badBuild("bad_param", "summary must be 1..280 chars without <> or URLs");
    if (!fee || fee.length > 160) return badBuild("bad_param", "fee_policy must be 1..160 chars");
    if (typeof sla !== "number" || !Number.isInteger(sla) || sla < 1 || sla > 168) return badBuild("bad_param", "sla_hours must be an integer 1..168");
    const pubkey = hexField(args.pubkey);
    if (pubkey && isOperator(pubkey, excluded)) return badBuild("operator_key", "KlickyMart operator keys cannot publish arbiter profiles");
    return {
      status: 200,
      body: {
        ok: true,
        type: "arbiter_profile",
        unsigned_event: {
          kind: NOSTR_KIND_ARBITER_PROFILE,
          content: JSON.stringify({ name, summary, rails: [ARBITRATION_RAIL], fee_policy: fee, sla_hours: sla }),
          tags: [["d", slug], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"]],
        },
        unsigned: true,
        signed_by_worker: false,
        note: "Unsigned kind 30424. Sign it with the arbiter key itself. KlickyMart never signs or publishes it.",
        disclaimer: ARBITRATION_DISCLAIMER,
      },
    };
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
    if (typeof content !== "string" || [...content].length > 140 || /[<>@]/.test(content) || /https?:\/\//i.test(content)) {
      return badBuild("bad_param", "dispute content must be empty or <= 140 chars without <> @ or URLs");
    }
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
      if (payloadHasSecret(args.thread_events)) return badBuild("secret_sent", "Never send a secret key.");
      const encoded = encodeThread(args.thread_events);
      if (!encoded) return badBuild("bad_param", "thread_events must encode within 16 KiB");
      tags.push(["thread", encoded]);
    }
    return {
      status: 200,
      body: {
        ok: true,
        type: "dispute",
        unsigned_event: { kind: NOSTR_KIND_DISPUTE, content, tags },
        unsigned: true,
        signed_by_worker: false,
        note: "Unsigned kind 1424. Sign it with the filing party's key. KlickyMart never signs or publishes it. status on a later verify is not consent: read bound and error.",
        disclaimer: ARBITRATION_DISCLAIMER,
      },
    };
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
    if (typeof rationale !== "string" || [...rationale].length < 1 || [...rationale].length > 1000 || /[<>]/.test(rationale)) {
      return badBuild("bad_param", "rationale must be 1..1000 chars without <>");
    }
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
    return {
      status: 200,
      body: {
        ok: true,
        type: "ruling",
        unsigned_event: { kind: NOSTR_KIND_ARBITER_RULING, content: rationale, tags },
        unsigned: true,
        signed_by_worker: false,
        warning: RULING_SIGNING_WARNING,
        note: RULING_SIGNING_WARNING,
        disclaimer: ARBITRATION_DISCLAIMER,
      },
    };
  }
  return badBuild("bad_param", "type must be arbiter_tag, arbiter_profile, dispute, or ruling");
}

function encodeThread(events: unknown[]): string | null {
  const text = JSON.stringify(events);
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > 16 * 1024) return null;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
