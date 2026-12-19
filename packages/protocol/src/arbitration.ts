/** Ruling-only arbitration primitives. Pure: no I/O, no rank, no trust oracle.
 *  Handshake marks are recomputed here so this package never imports the worker. */
import {
  nostrEventId,
  verifyNostrEvent,
  type NostrEvent,
  type ParseResult,
} from "./verify.js";
import {
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_ARBITER_PROFILE,
  NOSTR_KIND_ARBITER_RULING,
  NOSTR_KIND_DISPUTE,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_NEED,
} from "./kinds.js";

export const ARBITRATION_RAIL = "ruling-only" as const;
export const ARBITRATION_MAX_EVENTS = 16;
export const ARBITRATION_THREAD_MAX_BYTES = 16 * 1024;
export const ARBITRATION_MAX_DISPUTES = 6;
export const ARBITRATION_MAX_RULINGS = 4;

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SPLIT_PCT_RE = /^[1-9][0-9]?$/;
const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F]/;
const SECRET_KEY_RE = /"(?:nsec|privkey|seckey)"/i;
const PROOF_TYPES = new Set(["url", "sha256", "tracking", "event", "order"]);
const REASONS = new Set(["non_delivery", "not_as_described", "non_payment", "other"]);
const VERDICTS = new Set(["requester", "fulfiller", "split", "dismissed"]);
const PROFILE_KEYS = new Set(["name", "summary", "rails", "fee_policy", "sla_hours"]);
const BLOCKING_MARKS = new Set(["orphan", "requester_mismatch", "not_directed", "self_fulfillment", "late_fulfilment"]);
const MAX_MSAT = 21_000_000n * 100_000_000n * 1000n;

export type ArbitrationStage = "escalated" | "withdrawn";
export type ArbitrationReason = "non_delivery" | "not_as_described" | "non_payment" | "other";
export type ArbitrationVerdict = "requester" | "fulfiller" | "split" | "dismissed";
export type ArbitrationStatus = "none" | "escalated" | "withdrawn" | "ruled" | "arbiter_equivocated";

export interface ArbiterTag {
  pubkey: string;
  rail: typeof ARBITRATION_RAIL;
  slug: string;
  pinned_id: string;
}

export type ArbiterTagClass =
  | { status: "none" }
  | { status: "multiple_arbiter_tags" }
  | { status: "malformed_arbiter_tag" }
  | ({ status: "ok" } & ArbiterTag);

export interface ParsedArbiterProfile {
  id: string;
  pubkey: string;
  created_at: number;
  slug: string;
  name: string;
  summary: string;
  rails: string[];
  fee_policy: string;
  sla_hours: number;
}

export interface ParsedDispute {
  id: string;
  pubkey: string;
  created_at: number;
  need_id: string;
  fulfillment_id: string;
  arbiter_pubkey: string;
  stage: ArbitrationStage;
  references_dispute: string | null;
  reason: ArbitrationReason;
  evidence_hash: string | null;
  content: string;
  embedded: { need: NostrEvent; fulfillment: NostrEvent } | null;
}

export interface ParsedRuling {
  id: string;
  pubkey: string;
  created_at: number;
  need_id: string;
  fulfillment_id: string;
  dispute_id: string;
  requester: string;
  fulfiller: string;
  rail: typeof ARBITRATION_RAIL;
  verdict: ArbitrationVerdict;
  split_pct_requester: string | null;
  evidence_hashes: string[];
  rationale: string;
}

export interface ArbitrationDispute {
  id: string;
  pubkey: string;
  created_at: number;
  stage: ArbitrationStage;
  reason: ArbitrationReason;
  evidence_hash: string | null;
  references_dispute: string | null;
  error: string | null;
}

export interface ArbitrationRuling {
  id: string;
  pubkey: string;
  created_at: number;
  verdict: ArbitrationVerdict;
  split_pct_requester: string | null;
  rail: typeof ARBITRATION_RAIL;
  dispute_id: string;
  evidence_hashes: string[];
  rationale: string;
}

export interface ArbitrationBinding {
  need_id: string | null;
  fulfillment_id: string | null;
  arbiter_pubkey: string | null;
  rail: typeof ARBITRATION_RAIL | null;
  arbiter_slug: string | null;
  pinned_profile_id: string | null;
  profile_changed: boolean;
  bound: boolean;
  error: string | null;
  handshake_marks: string[];
  status: ArbitrationStatus;
  canonical_ruling: ArbitrationRuling | null;
  rulings: ArbitrationRuling[];
  disputes: ArbitrationDispute[];
  withdrawn_by_filer: boolean;
  embedded_thread_used: boolean;
}

export interface ArbitrationThreadResult extends ArbitrationBinding {
  bindings: ArbitrationBinding[];
}

export interface VerifyArbitrationInput {
  events: readonly unknown[];
  targetNeedId?: string;
  targetFulfillmentId?: string;
  excludedOperatorPubkeys?: readonly string[];
  verifySignature?: (ev: NostrEvent) => boolean;
}

export interface ParseOpts {
  verifySignature?: (ev: NostrEvent) => boolean;
  excludedOperatorPubkeys?: readonly string[];
}

function fail<T>(code: string, message: string): ParseResult<T> {
  return { ok: false, code, message };
}

function chars(s: string): number {
  return [...s].length;
}

function hasBidi(s: string): boolean {
  return BIDI_RE.test(s);
}

function hasSecretText(s: string): boolean {
  return /nsec1/i.test(s) || /ncryptsec/i.test(s) || SECRET_KEY_RE.test(s);
}

function hasSecretValue(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasSecretValue);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "nsec" || k === "privkey" || k === "seckey") return true;
    if (hasSecretValue(v)) return true;
  }
  return false;
}

function tagsDirty(tags: string[][], content: string): string | null {
  if (hasBidi(content) || hasSecretText(content)) return hasBidi(content) ? "bidi" : "secret";
  for (const tag of tags) {
    for (const part of tag) {
      if (hasBidi(part)) return "bidi";
      if (hasSecretText(part)) return "secret";
    }
  }
  return null;
}

function forbiddenGraphTag(tags: string[][]): boolean {
  return tags.some((t) => t[0] === "r" || (t[0] === "a" && (t[1] ?? "").startsWith("31420:")));
}

function hasLabel(tags: string[][], label: string): boolean {
  const L = tags.filter((t) => t[0] === "L");
  const l = tags.filter((t) => t[0] === "l");
  return L.length === 1 && L[0]![1] === "klickymart" && l.length === 1 && l[0]![1] === label && l[0]![2] === "klickymart";
}

function eByMarker(tags: string[][], marker: string): string[][] {
  return tags.filter((t) => t[0] === "e" && t[3] === marker);
}

function oneHex(rows: string[][]): string | null {
  if (rows.length !== 1) return null;
  const id = rows[0]?.[1];
  return id && HEX64.test(id) ? id : null;
}

function excludedSet(keys: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const key of keys ?? []) {
    if (typeof key !== "string") continue;
    const norm = key.trim().toLowerCase();
    if (HEX64.test(norm)) out.add(norm);
  }
  return out;
}

export function authenticateEvent(ev: unknown, verifySignature?: (ev: NostrEvent) => boolean): NostrEvent | null {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return null;
  const e = ev as Partial<NostrEvent>;
  if (typeof e.id !== "string" || !HEX64.test(e.id)) return null;
  if (typeof e.pubkey !== "string" || !HEX64.test(e.pubkey)) return null;
  if (typeof e.sig !== "string" || !HEX128.test(e.sig)) return null;
  if (typeof e.created_at !== "number" || !Number.isInteger(e.created_at) || e.created_at <= 0) return null;
  if (typeof e.kind !== "number" || !Number.isInteger(e.kind) || e.kind < 0) return null;
  if (!Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) return null;
  if (typeof e.content !== "string") return null;
  const full = e as NostrEvent;
  if (nostrEventId(full) !== full.id) return null;
  if (verifySignature) return verifySignature(full) ? full : null;
  return verifyNostrEvent(full).ok ? full : null;
}

/** Classify the optional arbiter tag. Extra tags never affect handshake validity. */
export function classifyArbiterTags(tags: readonly string[][]): ArbiterTagClass {
  const rows = tags.filter((t) => t[0] === "arbiter");
  if (rows.length === 0) return { status: "none" };
  if (rows.length > 1) return { status: "multiple_arbiter_tags" };
  const t = rows[0] ?? [];
  if (t.length !== 5) return { status: "malformed_arbiter_tag" };
  const pubkey = t[1] ?? "";
  const rail = t[2] ?? "";
  const slug = t[3] ?? "";
  const pinned = t[4] ?? "";
  if (!HEX64.test(pubkey) || rail !== ARBITRATION_RAIL || !SLUG_RE.test(slug) || !HEX64.test(pinned)) {
    return { status: "malformed_arbiter_tag" };
  }
  return { status: "ok", pubkey, rail: ARBITRATION_RAIL, slug, pinned_id: pinned };
}

function decodeBase64Url(s: string): Uint8Array | null {
  if (s.length === 0 || s.length > 22000 || !/^[A-Za-z0-9_-]+={0,2}$/.test(s)) return null;
  const body = s.replace(/=+$/g, "");
  const pad = body.length % 4 === 0 ? "" : "=".repeat(4 - (body.length % 4));
  try {
    const bin = atob(body.replace(/-/g, "+").replace(/_/g, "/") + pad);
    if (bin.length > ARBITRATION_THREAD_MAX_BYTES) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    return out;
  } catch {
    return null;
  }
}

function decodeThread(raw: string, needId: string, fulfillmentId: string, verifySignature?: (ev: NostrEvent) => boolean): { need: NostrEvent; fulfillment: NostrEvent } | null {
  const bytes = decodeBase64Url(raw);
  if (!bytes) return null;
  const text = new TextDecoder().decode(bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const need = authenticateEvent(parsed[0], verifySignature);
  const fulfillment = authenticateEvent(parsed[1], verifySignature);
  if (!need || !fulfillment) return null;
  if (need.kind !== NOSTR_KIND_NEED || fulfillment.kind !== NOSTR_KIND_FULFILLMENT) return null;
  if (need.id !== needId || fulfillment.id !== fulfillmentId) return null;
  return { need, fulfillment };
}

export function parseArbiterProfileEvent(ev: unknown, opts: ParseOpts = {}): ParseResult<ParsedArbiterProfile> {
  const e = authenticateEvent(ev, opts.verifySignature);
  if (!e || e.kind !== NOSTR_KIND_ARBITER_PROFILE) return fail("bad_sig", "arbiter profile must be a signed kind 30424");
  const dirty = tagsDirty(e.tags, e.content);
  if (dirty) return fail(dirty, "profile contains secret material or bidi/zero-width characters");
  if (!hasLabel(e.tags, "arbiter-profile")) return fail("bad_label", "profile requires L=klickymart and l=arbiter-profile");
  const d = e.tags.filter((t) => t[0] === "d");
  if (d.length !== 1 || !SLUG_RE.test(d[0]?.[1] ?? "")) return fail("bad_d", "profile d tag must be one slug");
  if (excludedSet(opts.excludedOperatorPubkeys).has(e.pubkey)) return fail("operator_key", "operator keys cannot publish arbiter profiles");
  let body: unknown;
  try {
    body = JSON.parse(e.content);
  } catch {
    return fail("bad_content", "profile content must be JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("bad_content", "profile content must be a JSON object");
  const rec = body as Record<string, unknown>;
  if (hasSecretValue(rec)) return fail("secret", "profile JSON contains a secret key");
  for (const key of Object.keys(rec)) {
    if (!PROFILE_KEYS.has(key)) return fail("unknown_key", `unknown profile field ${key}`);
  }
  const name = rec.name;
  const summary = rec.summary;
  const rails = rec.rails;
  const fee = rec.fee_policy;
  const sla = rec.sla_hours;
  if (typeof name !== "string" || chars(name) < 1 || chars(name) > 80 || /[<>]/.test(name) || /https?:\/\//i.test(name)) {
    return fail("bad_fields", "profile name must be 1..80 chars without <> or URLs");
  }
  if (typeof summary !== "string" || chars(summary) < 1 || chars(summary) > 280 || /[<>]/.test(summary) || /https?:\/\//i.test(summary)) {
    return fail("bad_fields", "profile summary must be 1..280 chars without <> or URLs");
  }
  if (!Array.isArray(rails) || rails.length === 0 || rails.some((r) => r !== ARBITRATION_RAIL)) {
    return fail("bad_fields", "profile rails must be a non-empty array containing only ruling-only");
  }
  if (typeof fee !== "string" || chars(fee) < 1 || chars(fee) > 160) return fail("bad_fields", "fee_policy must be 1..160 chars");
  if (typeof sla !== "number" || !Number.isInteger(sla) || sla < 1 || sla > 168) return fail("bad_fields", "sla_hours must be an integer 1..168");
  return {
    ok: true,
    value: { id: e.id, pubkey: e.pubkey, created_at: e.created_at, slug: d[0]![1]!, name, summary, rails: rails as string[], fee_policy: fee, sla_hours: sla },
  };
}

export function parseDisputeEvent(ev: unknown, opts: ParseOpts = {}): ParseResult<ParsedDispute> {
  const e = authenticateEvent(ev, opts.verifySignature);
  if (!e || e.kind !== NOSTR_KIND_DISPUTE) return fail("bad_sig", "dispute must be a signed kind 1424");
  const dirty = tagsDirty(e.tags, e.content);
  if (dirty) return fail(dirty, "dispute contains secret material or bidi/zero-width characters");
  if (forbiddenGraphTag(e.tags)) return fail("forbidden_tag", "disputes cannot carry r or a 31420 tags");
  if (!hasLabel(e.tags, "dispute")) return fail("bad_label", "dispute requires L=klickymart and l=dispute");
  if (chars(e.content) > 140 || /[<>@]/.test(e.content) || /https?:\/\//i.test(e.content)) {
    return fail("bad_content", "dispute content must be empty or <= 140 chars without <> @ or URLs");
  }
  const needId = oneHex(eByMarker(e.tags, "need"));
  const fulfillmentId = oneHex(eByMarker(e.tags, "fulfillment"));
  const arbiter = oneHex(e.tags.filter((t) => t[0] === "p" && t[3] === "arbiter"));
  if (!needId || !fulfillmentId || !arbiter) return fail("bad_tags", "dispute needs need, fulfillment, and arbiter markers");
  if (e.tags.filter((t) => t[0] === "p").length !== 1) return fail("bad_tags", "dispute must have exactly one p tag");
  const stages = e.tags.filter((t) => t[0] === "stage");
  const stage = stages[0]?.[1];
  if (stages.length !== 1 || (stage !== "escalated" && stage !== "withdrawn")) return fail("bad_stage", "stage must be escalated or withdrawn");
  const reasons = e.tags.filter((t) => t[0] === "reason");
  const reason = reasons[0]?.[1];
  if (reasons.length !== 1 || !REASONS.has(reason ?? "")) return fail("bad_reason", "reason is not a v1 enum");
  const hashes = e.tags.filter((t) => t[0] === "evidence_hash");
  if (hashes.length > 1 || hashes.some((t) => t.length !== 2 || !HEX64.test(t[1] ?? ""))) return fail("bad_evidence", "at most one lowercase evidence hash");
  const disputeRefs = eByMarker(e.tags, "dispute");
  if (stage === "withdrawn") {
    if (disputeRefs.length !== 1 || !HEX64.test(disputeRefs[0]?.[1] ?? "")) return fail("bad_tags", "withdrawal must reference the escalated dispute");
  } else if (disputeRefs.length !== 0) {
    return fail("bad_tags", "escalated disputes must not reference another dispute");
  }
  const extraE = e.tags.filter((t) => t[0] === "e" && t[3] !== "need" && t[3] !== "fulfillment" && t[3] !== "dispute");
  if (extraE.length) return fail("bad_tags", "unexpected e marker on dispute");
  const threads = e.tags.filter((t) => t[0] === "thread");
  if (threads.length > 1 || threads.some((t) => t.length !== 2)) return fail("bad_thread", "at most one thread tag");
  let embedded: ParsedDispute["embedded"] = null;
  if (threads.length === 1) {
    embedded = decodeThread(threads[0]![1] ?? "", needId, fulfillmentId, opts.verifySignature);
    if (!embedded) return fail("bad_thread", "thread tag must be base64url of two signed events within 16 KiB");
  }
  return {
    ok: true,
    value: {
      id: e.id,
      pubkey: e.pubkey,
      created_at: e.created_at,
      need_id: needId,
      fulfillment_id: fulfillmentId,
      arbiter_pubkey: arbiter,
      stage,
      references_dispute: stage === "withdrawn" ? disputeRefs[0]![1]! : null,
      reason: reason as ArbitrationReason,
      evidence_hash: hashes[0]?.[1] ?? null,
      content: e.content,
      embedded,
    },
  };
}

export function parseArbiterRulingEvent(ev: unknown, opts: ParseOpts = {}): ParseResult<ParsedRuling> {
  const e = authenticateEvent(ev, opts.verifySignature);
  if (!e || e.kind !== NOSTR_KIND_ARBITER_RULING) return fail("bad_sig", "ruling must be a signed kind 1425");
  const dirty = tagsDirty(e.tags, e.content);
  if (dirty) return fail(dirty, "ruling contains secret material or bidi/zero-width characters");
  if (forbiddenGraphTag(e.tags) || e.tags.some((t) => t[0] === "settlement_ref")) return fail("forbidden_tag", "rulings cannot carry r, a 31420, or settlement_ref tags");
  if (!hasLabel(e.tags, "arbiter-ruling")) return fail("bad_label", "ruling requires L=klickymart and l=arbiter-ruling");
  if (chars(e.content) < 1 || chars(e.content) > 1000 || /[<>]/.test(e.content)) {
    return fail("bad_content", "rationale must be 1..1000 chars without <>");
  }
  const needId = oneHex(eByMarker(e.tags, "need"));
  const fulfillmentId = oneHex(eByMarker(e.tags, "fulfillment"));
  const disputeId = oneHex(eByMarker(e.tags, "dispute"));
  const requester = oneHex(e.tags.filter((t) => t[0] === "p" && t[3] === "requester"));
  const fulfiller = oneHex(e.tags.filter((t) => t[0] === "p" && t[3] === "fulfiller"));
  if (!needId || !fulfillmentId || !disputeId || !requester || !fulfiller) return fail("bad_tags", "ruling markers are incomplete");
  const pTags = e.tags.filter((t) => t[0] === "p");
  if (pTags.length !== 2) return fail("bad_tags", "ruling must have exactly requester and fulfiller p tags");
  const rails = e.tags.filter((t) => t[0] === "rail");
  if (rails.length !== 1 || rails[0]?.[1] !== ARBITRATION_RAIL) return fail("bad_rail", "rail must be ruling-only");
  const verdicts = e.tags.filter((t) => t[0] === "verdict");
  const verdict = verdicts[0]?.[1];
  if (verdicts.length !== 1 || !VERDICTS.has(verdict ?? "")) return fail("bad_verdict", "verdict must be requester, fulfiller, split, or dismissed");
  const splits = e.tags.filter((t) => t[0] === "split_pct_requester");
  if (verdict === "split") {
    if (splits.length !== 1 || !SPLIT_PCT_RE.test(splits[0]?.[1] ?? "")) return fail("bad_split", "split requires split_pct_requester 1..99");
  } else if (splits.length !== 0) {
    return fail("bad_split", "split_pct_requester is forbidden unless verdict is split");
  }
  const hashes = e.tags.filter((t) => t[0] === "evidence_hash");
  if (hashes.length > 4 || hashes.some((t) => t.length !== 2 || !HEX64.test(t[1] ?? ""))) return fail("bad_evidence", "ruling allows 0..4 lowercase evidence hashes");
  return {
    ok: true,
    value: {
      id: e.id,
      pubkey: e.pubkey,
      created_at: e.created_at,
      need_id: needId,
      fulfillment_id: fulfillmentId,
      dispute_id: disputeId,
      requester,
      fulfiller,
      rail: ARBITRATION_RAIL,
      verdict: verdict as ArbitrationVerdict,
      split_pct_requester: verdict === "split" ? splits[0]![1]! : null,
      evidence_hashes: hashes.map((t) => t[1]!),
      rationale: e.content,
    },
  };
}

function parseMsat(v: unknown): bigint | null {
  if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(v)) return null;
  const n = BigInt(v);
  return n <= MAX_MSAT ? n : null;
}

interface HsNeed {
  id: string;
  pubkey: string;
  created_at: number;
  offerMsat: bigint | null;
  offerUnit: string | null;
  directedTo: string[];
  expiration: number | null;
  tags: string[][];
}

interface HsFul {
  id: string;
  pubkey: string;
  created_at: number;
  needId: string;
  requester: string;
  owedMsat: bigint | null;
  noProof: boolean;
  tags: string[][];
}

interface HsAcc {
  pubkey: string;
  needId: string | null;
  fulfillmentId: string | null;
  fulfiller: string | null;
  review: boolean;
}

function validateNeed(ev: NostrEvent): HsNeed | null {
  if (ev.kind !== NOSTR_KIND_NEED) return null;
  const amounts = ev.tags.filter((t) => t[0] === "amount");
  if (amounts.length > 1) return null;
  let offerMsat: bigint | null = null;
  let offerUnit: string | null = null;
  if (amounts[0]) {
    offerMsat = parseMsat(amounts[0][1]);
    offerUnit = amounts[0][2] ?? "msat";
    if (offerMsat === null) return null;
  }
  const directedTo = ev.tags.filter((t) => t[0] === "p").map((t) => t[1] ?? "");
  if (directedTo.some((p) => !HEX64.test(p))) return null;
  const ex = ev.tags.filter((t) => t[0] === "expiration");
  if (ex.length > 1) return null;
  let expiration: number | null = null;
  if (ex[0]) {
    if (!/^[0-9]+$/.test(ex[0][1] ?? "")) return null;
    expiration = Number(ex[0][1]);
    if (!Number.isInteger(expiration)) return null;
  }
  if (eByMarker(ev.tags, "need").length || eByMarker(ev.tags, "fulfillment").length) return null;
  return { id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, offerMsat, offerUnit, directedTo, expiration, tags: ev.tags };
}

function validateFulfillment(ev: NostrEvent): HsFul | null {
  if (ev.kind !== NOSTR_KIND_FULFILLMENT) return null;
  const needs = eByMarker(ev.tags, "need");
  if (needs.length !== 1 || !HEX64.test(needs[0]?.[1] ?? "")) return null;
  const ps = ev.tags.filter((t) => t[0] === "p");
  if (ps.length !== 1 || !HEX64.test(ps[0]?.[1] ?? "")) return null;
  if (eByMarker(ev.tags, "fulfillment").length) return null;
  const amounts = ev.tags.filter((t) => t[0] === "amount");
  if (amounts.length > 1) return null;
  let owedMsat: bigint | null = null;
  if (amounts[0]) {
    owedMsat = parseMsat(amounts[0][1]);
    if (owedMsat === null) return null;
  }
  let proofs = 0;
  for (const t of ev.tags.filter((x) => x[0] === "proof")) {
    if (!PROOF_TYPES.has(t[1] ?? "") || !t[2]) return null;
    if ((t[1] === "sha256" || t[1] === "event") && !HEX64.test(t[2])) return null;
    proofs++;
  }
  const bolt = ev.tags.filter((t) => t[0] === "bolt11");
  if (bolt.length > 1) return null;
  if (bolt[0] && !/^ln(bc|tb|bcrt)/i.test(bolt[0][1] ?? "")) return null;
  return {
    id: ev.id,
    pubkey: ev.pubkey,
    created_at: ev.created_at,
    needId: needs[0]![1]!,
    requester: ps[0]![1]!,
    owedMsat,
    noProof: proofs === 0 && !ev.content.trim(),
    tags: ev.tags,
  };
}

function validateAcceptance(ev: NostrEvent): HsAcc | null {
  if (ev.kind !== NOSTR_KIND_ACCEPTANCE) return null;
  const needs = eByMarker(ev.tags, "need");
  const fuls = eByMarker(ev.tags, "fulfillment");
  const review = needs.length === 0;
  if (needs.length > 1 || fuls.length > 1) return null;
  if (needs.length === 1 && fuls.length !== 1) return null;
  for (const t of [...needs, ...fuls]) if (!HEX64.test(t[1] ?? "")) return null;
  const ps = ev.tags.filter((t) => t[0] === "p");
  if (!review && (ps.length !== 1 || !HEX64.test(ps[0]?.[1] ?? ""))) return null;
  if (review && !ev.tags.some((t) => t[0] === "a" && (t[1] ?? "").startsWith("31420:")) && !ev.tags.some((t) => t[0] === "r")) return null;
  const amount = ev.tags.filter((t) => t[0] === "amount");
  const tip = ev.tags.filter((t) => t[0] === "tip");
  if (amount.length > 1 || tip.length > 1) return null;
  const amountMsat = amount[0] ? parseMsat(amount[0][1]) : null;
  const tipMsat = tip[0] ? parseMsat(tip[0][1]) : null;
  if (amount[0] && amountMsat === null) return null;
  if (tip[0] && tipMsat === null) return null;
  if (tipMsat !== null && amountMsat === null) return null;
  if (tipMsat !== null && amountMsat !== null && tipMsat > amountMsat) return null;
  const st = ev.tags.find((t) => t[0] === "status")?.[1] ?? "accepted";
  if (st !== "accepted" && st !== "rejected") return null;
  const pre = ev.tags.find((t) => t[0] === "preimage")?.[1];
  const zap = ev.tags.find((t) => t[0] === "zap")?.[1];
  if (pre !== undefined && !HEX64.test(pre)) return null;
  if (zap !== undefined && !HEX64.test(zap)) return null;
  return { pubkey: ev.pubkey, needId: needs[0]?.[1] ?? null, fulfillmentId: fuls[0]?.[1] ?? null, fulfiller: ps[0]?.[1] ?? null, review };
}

function fulfillmentMarks(ful: HsFul, need: HsNeed | null): string[] {
  if (!need) return ["orphan"];
  const marks: string[] = [];
  if (need.pubkey === ful.pubkey) marks.push("self_fulfillment");
  if (ful.requester !== need.pubkey) marks.push("requester_mismatch");
  if (need.directedTo.length && !need.directedTo.includes(ful.pubkey)) marks.push("not_directed");
  if (ful.owedMsat !== null) {
    if (need.offerMsat === null) marks.push("owed_without_offer");
    else if (need.offerUnit !== "msat") marks.push("unit_not_comparable");
    else if (ful.owedMsat > need.offerMsat) marks.push("owed_exceeds_offer");
  }
  if (ful.noProof) marks.push("no_proof");
  if (need.expiration !== null && ful.created_at > need.expiration) marks.push("late_fulfilment");
  return marks;
}

function blank(partial: Partial<ArbitrationBinding> = {}): ArbitrationBinding {
  return {
    need_id: null,
    fulfillment_id: null,
    arbiter_pubkey: null,
    rail: null,
    arbiter_slug: null,
    pinned_profile_id: null,
    profile_changed: false,
    bound: false,
    error: null,
    handshake_marks: [],
    status: "none",
    canonical_ruling: null,
    rulings: [],
    disputes: [],
    withdrawn_by_filer: false,
    embedded_thread_used: false,
    ...partial,
  };
}

function tagError(a: ArbiterTagClass, b: ArbiterTagClass): string | null {
  if (a.status === "multiple_arbiter_tags" || b.status === "multiple_arbiter_tags") return "multiple_arbiter_tags";
  if (a.status === "malformed_arbiter_tag" || b.status === "malformed_arbiter_tag") return "malformed_arbiter_tag";
  if (a.status === "none" && b.status === "none") return null;
  if (a.status !== "ok" || b.status !== "ok") return "arbiter_mismatch";
  if (a.pubkey !== b.pubkey || a.rail !== b.rail || a.slug !== b.slug || a.pinned_id !== b.pinned_id) return "arbiter_mismatch";
  return null;
}

function toRuling(r: ParsedRuling): ArbitrationRuling {
  return {
    id: r.id,
    pubkey: r.pubkey,
    created_at: r.created_at,
    verdict: r.verdict,
    split_pct_requester: r.split_pct_requester,
    rail: r.rail,
    dispute_id: r.dispute_id,
    evidence_hashes: r.evidence_hashes,
    rationale: r.rationale,
  };
}

function rulingTuple(r: ArbitrationRuling): string {
  return `${r.verdict}\0${r.split_pct_requester ?? ""}\0${r.rail}`;
}

export function verifyArbitrationThread(input: VerifyArbitrationInput): ArbitrationThreadResult {
  const events = input.events;
  if (!Array.isArray(events)) return { ...blank({ error: "bad_input" }), bindings: [] };
  if (events.length > ARBITRATION_MAX_EVENTS) return { ...blank({ error: "too_many_events" }), bindings: [] };
  const targetNeed = input.targetNeedId;
  const targetFul = input.targetFulfillmentId;
  if (targetNeed !== undefined && !HEX64.test(targetNeed)) return { ...blank({ error: "malformed_target" }), bindings: [] };
  if (targetFul !== undefined && !HEX64.test(targetFul)) return { ...blank({ error: "malformed_target" }), bindings: [] };
  const excluded = excludedSet(input.excludedOperatorPubkeys);
  const hook = input.verifySignature;

  const authed: NostrEvent[] = [];
  const seen = new Set<string>();
  for (const raw of events) {
    const ev = authenticateEvent(raw, hook);
    if (!ev || seen.has(ev.id)) continue;
    seen.add(ev.id);
    authed.push(ev);
  }

  const topNeeds = new Map<string, NostrEvent>();
  const topFuls = new Map<string, NostrEvent>();
  const acceptances: NostrEvent[] = [];
  const profiles: ParsedArbiterProfile[] = [];
  const disputes: ParsedDispute[] = [];
  const rulings: ParsedRuling[] = [];
  for (const ev of authed) {
    if (ev.kind === NOSTR_KIND_NEED && !topNeeds.has(ev.id)) topNeeds.set(ev.id, ev);
    else if (ev.kind === NOSTR_KIND_FULFILLMENT && !topFuls.has(ev.id)) topFuls.set(ev.id, ev);
    else if (ev.kind === NOSTR_KIND_ACCEPTANCE) acceptances.push(ev);
    else if (ev.kind === NOSTR_KIND_ARBITER_PROFILE) {
      const parsed = parseArbiterProfileEvent(ev, { verifySignature: () => true, excludedOperatorPubkeys: [...excluded] });
      if (parsed.ok) profiles.push(parsed.value);
    } else if (ev.kind === NOSTR_KIND_DISPUTE) {
      const parsed = parseDisputeEvent(ev, { verifySignature: hook });
      if (parsed.ok) disputes.push(parsed.value);
    } else if (ev.kind === NOSTR_KIND_ARBITER_RULING) {
      const parsed = parseArbiterRulingEvent(ev, { verifySignature: () => true });
      if (parsed.ok) rulings.push(parsed.value);
    }
  }

  const embeddedNeeds = new Map<string, NostrEvent>();
  const embeddedFuls = new Map<string, NostrEvent>();
  for (const d of disputes) {
    if (!d.embedded) continue;
    if (!embeddedNeeds.has(d.embedded.need.id)) embeddedNeeds.set(d.embedded.need.id, d.embedded.need);
    if (!embeddedFuls.has(d.embedded.fulfillment.id)) embeddedFuls.set(d.embedded.fulfillment.id, d.embedded.fulfillment);
  }

  const fulById = new Map<string, NostrEvent>(embeddedFuls);
  for (const [id, ev] of topFuls) fulById.set(id, ev);

  let candidates = [...fulById.values()];
  if (targetFul) candidates = candidates.filter((ev) => ev.id === targetFul);
  if (targetNeed) {
    candidates = candidates.filter((ev) => eByMarker(ev.tags, "need")[0]?.[1] === targetNeed);
  }
  if (targetFul && candidates.length === 0) {
    const missing = blank({ fulfillment_id: targetFul, need_id: targetNeed ?? null, error: "orphan", handshake_marks: ["orphan"] });
    return { ...missing, bindings: [missing] };
  }
  if (candidates.length === 0) return { ...blank(), bindings: [] };

  const bindings = candidates.map((fulEv) => bindOne(fulEv, {
    topNeeds, topFuls, embeddedNeeds, acceptances, profiles, disputes, rulings, excluded,
  }));
  if (!targetFul && bindings.length > 1) {
    return { ...blank({ error: "multiple_fulfillments" }), bindings };
  }
  const only = bindings[0]!;
  return { ...only, bindings: [only] };
}

function bindOne(fulEv: NostrEvent, ctx: {
  topNeeds: Map<string, NostrEvent>;
  topFuls: Map<string, NostrEvent>;
  embeddedNeeds: Map<string, NostrEvent>;
  acceptances: NostrEvent[];
  profiles: ParsedArbiterProfile[];
  disputes: ParsedDispute[];
  rulings: ParsedRuling[];
  excluded: Set<string>;
}): ArbitrationBinding {
  const fulParsed = validateFulfillment(fulEv);
  const needId = fulParsed?.needId ?? eByMarker(fulEv.tags, "need")[0]?.[1] ?? null;
  const topNeed = needId ? ctx.topNeeds.get(needId) ?? null : null;
  const embeddedNeed = needId ? ctx.embeddedNeeds.get(needId) ?? null : null;
  const needEv = topNeed ?? embeddedNeed;
  const needParsed = needEv ? validateNeed(needEv) : null;
  const embeddedThreadUsed = !ctx.topFuls.has(fulEv.id) || (!!needId && !ctx.topNeeds.has(needId) && !!embeddedNeed);
  const base = blank({
    need_id: needParsed?.id ?? (HEX64.test(needId ?? "") ? needId : null),
    fulfillment_id: fulEv.id,
    embedded_thread_used: embeddedThreadUsed,
  });
  if (!fulParsed) return { ...base, error: "invalid", handshake_marks: ["invalid"] };
  if (!needParsed) return { ...base, error: "orphan", handshake_marks: ["orphan"] };

  const marks = fulfillmentMarks(fulParsed, needParsed);
  const blocking = marks.find((m) => BLOCKING_MARKS.has(m)) ?? null;
  const tagA = classifyArbiterTags(needParsed.tags);
  const tagB = classifyArbiterTags(fulParsed.tags);
  const agreed = tagA.status === "ok" && tagB.status === "ok" && tagError(tagA, tagB) === null ? tagA : null;
  const profileChanged = agreed
    ? ctx.profiles.some((p) => p.pubkey === agreed.pubkey && p.slug === agreed.slug && p.id !== agreed.pinned_id)
    : false;
  const tagged = agreed
    ? {
      arbiter_pubkey: agreed.pubkey,
      rail: agreed.rail,
      arbiter_slug: agreed.slug,
      pinned_profile_id: agreed.pinned_id,
      profile_changed: profileChanged,
    }
    : { profile_changed: false };

  const pairDisputes = ctx.disputes.filter((d) => d.need_id === needParsed.id && d.fulfillment_id === fulParsed.id);
  const { accepted, rejected } = acceptDisputes(pairDisputes, needParsed, fulParsed);
  const consent = needParsed.directedTo.includes(fulParsed.pubkey)
    || ctx.acceptances.some((ev) => consents(ev, needParsed, fulParsed))
    || accepted.some((d) => d.stage === "escalated" && d.pubkey === needParsed.pubkey);

  let error: string | null = blocking;
  if (!error && (ctx.excluded.has(fulParsed.pubkey) || (agreed !== null && ctx.excluded.has(agreed.pubkey)))) error = "operator_key";
  if (!error) error = tagError(tagA, tagB);
  if (!error && agreed && (agreed.pubkey === needParsed.pubkey || agreed.pubkey === fulParsed.pubkey)) error = "self_arbitration";
  if (!error && !agreed && tagA.status === "none" && tagB.status === "none") error = null;
  const bound = error === null && !!agreed && consent;
  if (!bound && error === null && agreed && !consent) error = "no_requester_consent";

  const disputeViews: ArbitrationDispute[] = [
    ...accepted.map((d) => disputeView(d, null)),
    ...rejected,
  ];
  if (!bound || !agreed) {
    return {
      ...base,
      ...tagged,
      error,
      handshake_marks: marks,
      status: agreed ? statusFrom(accepted, []) : "none",
      disputes: disputeViews,
      canonical_ruling: null,
      rulings: [],
    };
  }

  const escalated = new Map(accepted.filter((d) => d.stage === "escalated").map((d) => [d.id, d]));
  const validRulings: ArbitrationRuling[] = [];
  for (const r of ctx.rulings) {
    if (validRulings.length >= ARBITRATION_MAX_RULINGS) break;
    if (r.pubkey !== agreed.pubkey) continue;
    if (r.need_id !== needParsed.id || r.fulfillment_id !== fulParsed.id) continue;
    if (r.requester !== needParsed.pubkey || r.fulfiller !== fulParsed.pubkey || r.rail !== agreed.rail) continue;
    const dispute = escalated.get(r.dispute_id);
    if (!dispute || r.created_at < dispute.created_at) continue;
    validRulings.push(toRuling(r));
  }
  const withdrawnIds = new Set(accepted.filter((d) => d.stage === "withdrawn").map((d) => d.references_dispute));
  const withdrawnByFiler = validRulings.some((r) => withdrawnIds.has(r.dispute_id));
  if (validRulings.length === 0) {
    return {
      ...base,
      ...tagged,
      bound: true,
      error: null,
      handshake_marks: marks,
      status: statusFrom(accepted, []),
      disputes: disputeViews,
      canonical_ruling: null,
      rulings: [],
      withdrawn_by_filer: false,
    };
  }
  const same = validRulings.every((r) => rulingTuple(r) === rulingTuple(validRulings[0]!));
  if (!same) {
    return {
      ...base,
      ...tagged,
      bound: true,
      error: null,
      handshake_marks: marks,
      status: "arbiter_equivocated",
      canonical_ruling: null,
      rulings: validRulings,
      disputes: disputeViews,
      withdrawn_by_filer: withdrawnByFiler,
    };
  }
  const canonical = validRulings[0]!;
  return {
    ...base,
    ...tagged,
    bound: true,
    error: null,
    handshake_marks: marks,
    status: "ruled",
    canonical_ruling: canonical,
    rulings: [canonical],
    disputes: disputeViews,
    withdrawn_by_filer: withdrawnByFiler,
  };
}

function disputeView(d: ParsedDispute, error: string | null): ArbitrationDispute {
  return {
    id: d.id,
    pubkey: d.pubkey,
    created_at: d.created_at,
    stage: d.stage,
    reason: d.reason,
    evidence_hash: d.evidence_hash,
    references_dispute: d.references_dispute,
    error,
  };
}

function acceptDisputes(rows: ParsedDispute[], need: HsNeed, ful: HsFul): { accepted: ParsedDispute[]; rejected: ArbitrationDispute[] } {
  const floor = Math.max(need.created_at, ful.created_at);
  const party = new Set([need.pubkey, ful.pubkey]);
  const escalated: ParsedDispute[] = [];
  const accepted: ParsedDispute[] = [];
  const rejected: ArbitrationDispute[] = [];
  const structuralEscalations = rows.filter((d) => d.stage === "escalated" && d.created_at >= floor && party.has(d.pubkey));
  const escalationById = new Map(structuralEscalations.map((d) => [d.id, d]));
  for (const d of rows) {
    if (accepted.length >= ARBITRATION_MAX_DISPUTES) break;
    if (d.created_at < floor) {
      rejected.push(disputeView(d, "clock_skew"));
      continue;
    }
    if (!party.has(d.pubkey)) {
      rejected.push(disputeView(d, "unauthorized_filer"));
      continue;
    }
    if (d.stage === "escalated") {
      accepted.push(d);
      escalated.push(d);
      continue;
    }
    const ref = d.references_dispute ? escalationById.get(d.references_dispute) : undefined;
    if (!ref) {
      rejected.push(disputeView(d, "orphan_withdrawal"));
      continue;
    }
    if (ref.pubkey !== d.pubkey) {
      rejected.push(disputeView(d, "unauthorized_withdrawal"));
      continue;
    }
    accepted.push(d);
  }
  return { accepted, rejected };
}

function consents(ev: NostrEvent, need: HsNeed, ful: HsFul): boolean {
  const acc = validateAcceptance(ev);
  if (!acc || acc.review) return false;
  return acc.pubkey === need.pubkey && acc.needId === need.id && acc.fulfillmentId === ful.id && acc.fulfiller === ful.pubkey;
}

function statusFrom(accepted: ParsedDispute[], rulings: ArbitrationRuling[]): ArbitrationStatus {
  if (rulings.length) return "ruled";
  const withdrawn = new Set(accepted.filter((d) => d.stage === "withdrawn").map((d) => d.references_dispute));
  const active = accepted.some((d) => d.stage === "escalated" && !withdrawn.has(d.id));
  if (active) return "escalated";
  if (accepted.some((d) => d.stage === "withdrawn")) return "withdrawn";
  return "none";
}
