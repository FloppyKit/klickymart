/** Relay-native Trusted Arbiters and ruling-only dispute UI. No worker HTTP. No escrow. */

import { decode as decodeNip19, npubEncode } from "nostr-tools/nip19";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { v2 as nip44v2 } from "nostr-tools/nip44";
import {
  ARBITRATION_FUTURE_SKEW_S,
  ARBITRATION_MAX_EVENTS,
  ARBITRATION_RAIL,
  ARBITRATION_THREAD_MAX_BYTES,
  KLICKYMART_OPERATOR_PUBKEYS,
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_ARBITER_PROFILE,
  NOSTR_KIND_ARBITER_RULING,
  NOSTR_KIND_DISPUTE,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_NEED,
  classifyArbiterTags,
  parseArbiterProfileEvent,
  parseArbiterRulingEvent,
  parseDisputeEvent,
  verifyArbitrationThread,
  type ArbiterTag,
  type ArbitrationReason,
  type ArbitrationRuling,
  type ArbitrationThreadResult,
  type NostrEvent,
  type ParsedArbiterProfile,
} from "@klickymart/protocol";
import { el } from "./dom.js";
import type { UnsignedEvent } from "./events.js";
import type { RelayProfile } from "./profiles.js";
import { fetchFilters, loadFollowSet } from "./relay-client.js";

export const DEFAULT_ARBITER_D = "klickymart-arbiters";
export const ARBITER_COORD_STORAGE_KEY = "km-client-trusted-arbiters-coord";
export const ARBITER_D_STORAGE_KEY = "km-client-trusted-arbiters-d";
export const CRAWLER_D_REUSE_WARNING = "A key you trust to crawl stores is not automatically a key you trust to rule on disputes";
export const ARBITRATION_DISCLAIMER = "KlickyMart never holds funds, never acts as an arbiter, and does not verify, endorse, or supervise arbiters.";
export const UNMATCHED_PAYMENT_WARNING = "This payment request is not covered by the arbiter named on the agreed fulfillment.";
export const NOT_IN_LIST_COPY = "Arbiter not in your Trusted Arbiters list";
export const NOT_IN_LIST_NOTE = "Do not rely on rulings from keys outside your list.";
export const IN_LIST_COPY = "Arbiter you both named (in your Trusted Arbiters list)";
export const PROFILE_CHANGED_COPY = "Warning: arbiter updated their profile after this trade was tagged.";
export const EQUIVOCATION_COPY = "ARBITER EQUIVOCATED: this arbiter signed conflicting rulings on this thread";
export const RULING_DISPLAY_NOTE = "Rulings are display-only and never alter KlickyMart rankings or handshake records.";
export const THREAD_REPUBLISH_WARNING = "Escalating republishes the signed 420 and 421 events publicly inside the 1424, even if those events were previously deleted via NIP-09 or expired via NIP-40.";
export const PRIVATE_EVIDENCE_GUIDANCE = "Receipts, tracking numbers, and home addresses belong ONLY in an encrypted NIP-17 DM (kind 1059 / NIP-44) sent directly to the arbiter, alongside the 32-byte salt. Do not paste them into a public event.";
export const PRIVATE_SEND_BLOCKED = "This signer does not expose nip44.encrypt. Private evidence cannot be sent from this client. There is no plaintext fallback.";
export const UNTRUSTED_ECHO_WARNING = "This arbiter is not in your Trusted Arbiters list. The 421 will not copy their tag unless you type the full pubkey. Do not rely on rulings from keys outside your list.";
export const FUTURE_DATED_WARNING = "Warning: future-dated 420 or 421. This thread was checked with the current clock. Do not treat a future-dated 420 or 421 as bound.";

const HEX64 = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CTRL_RE = /[\r\n\x00-\x1f\u007f]/;
const REASONS = new Set<ArbitrationReason>(["non_delivery", "not_as_described", "non_payment", "other"]);

export interface ArbiterSettings {
  coordinate: string;
  dTag: string;
  pubkeys: string[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem?(key: string, value: string): void;
}

/** User settings only. The second argument is accepted so callers can pass a URL and prove it is ignored. */
export function readArbiterSettings(storage: StorageLike, _urlOrTradeOrListing?: string): ArbiterSettings {
  const coordinate = (storage.getItem(ARBITER_COORD_STORAGE_KEY) ?? "").trim();
  const dTag = (storage.getItem(ARBITER_D_STORAGE_KEY) ?? "").trim() || DEFAULT_ARBITER_D;
  return { coordinate, dTag, pubkeys: [] };
}

export function crawlerDTag(coord: string): string | null {
  const parts = coord.trim().split(":");
  if (parts.length < 3 || parts[0] !== "30000") return null;
  const d = parts.slice(2).join(":");
  return d || null;
}

export function dTagReuseWarning(arbiterD: string, crawlerCoord: string): string | null {
  const other = crawlerDTag(crawlerCoord);
  if (!other || !arbiterD.trim()) return null;
  return other === arbiterD.trim() ? CRAWLER_D_REUSE_WARNING : null;
}

function ownerFromCoord(raw: string): string | null {
  const s = raw.trim();
  if (HEX64.test(s.toLowerCase())) return s.toLowerCase();
  if (s.startsWith("npub1")) {
    try {
      const dec = decodeNip19(s);
      if (dec.type === "npub" && typeof dec.data === "string" && HEX64.test(dec.data)) return dec.data;
    } catch {
      return null;
    }
  }
  return null;
}

export function toNpub(hex: string): string | null {
  const pk = hex.trim().toLowerCase();
  if (!HEX64.test(pk)) return null;
  try {
    return npubEncode(pk);
  } catch {
    return null;
  }
}

export function listOwnerBadge(ownerHex: string | null, viewerHex: string | null): string {
  const owner = (ownerHex || viewerHex || "").toLowerCase();
  const npub = owner ? toNpub(owner) : null;
  if (!npub) return "Trusted Arbiters list is empty. No pubkey is pre-selected.";
  if (ownerHex && viewerHex && ownerHex.toLowerCase() !== viewerHex.toLowerCase()) {
    return `Community list owned by ${npub}`;
  }
  return `List owner ${npub}`;
}

export function isOperatorPubkey(pubkey: string): boolean {
  return KLICKYMART_OPERATOR_PUBKEYS.includes(pubkey.trim().toLowerCase());
}

export function rulingOnlyChoices(trusted: readonly string[], profiles: readonly ParsedArbiterProfile[]): ParsedArbiterProfile[] {
  const allow = new Set(trusted.map((p) => p.toLowerCase()));
  const newest = new Map<string, ParsedArbiterProfile>();
  for (const profile of profiles) {
    if (!allow.has(profile.pubkey.toLowerCase())) continue;
    if (!profile.rails.includes(ARBITRATION_RAIL)) continue;
    if (isOperatorPubkey(profile.pubkey)) continue;
    const prev = newest.get(profile.pubkey);
    if (!prev || profile.created_at > prev.created_at) newest.set(profile.pubkey, profile);
  }
  return [...newest.values()];
}

function cleanText(raw: string, max: number): string {
  const s = raw.trim();
  if (!s || s.length > max || CTRL_RE.test(s)) throw new Error("Text is invalid");
  return s;
}

export function arbiterTag(tag: ArbiterTag): string[] {
  const row = ["arbiter", tag.pubkey.toLowerCase(), ARBITRATION_RAIL, tag.slug, tag.pinned_id.toLowerCase()];
  if (classifyArbiterTags([row]).status !== "ok") throw new Error("Arbiter tag is invalid");
  if (isOperatorPubkey(tag.pubkey)) throw new Error("KlickyMart operator keys cannot be named as arbiter");
  return row;
}

/** Trade 420. Never a stall task: no 30420 a tag, no arbiter unless the caller passed one. */
export function buildTradeNeedEvent(draft: {
  description: string;
  counterparty?: string;
  amountMsat?: string;
  arbiter?: ArbiterTag | null;
}, nowS = Math.floor(Date.now() / 1000)): UnsignedEvent {
  const description = cleanText(draft.description, 2000);
  const tags: string[][] = [];
  if (draft.counterparty?.trim()) {
    const pk = draft.counterparty.trim().toLowerCase();
    if (!HEX64.test(pk)) throw new Error("Counterparty pubkey is invalid");
    tags.push(["p", pk]);
  }
  if (draft.amountMsat?.trim()) {
    if (!/^(0|[1-9][0-9]{0,15})$/.test(draft.amountMsat.trim())) throw new Error("Amount is invalid");
    tags.push(["amount", draft.amountMsat.trim(), "msat"]);
  }
  if (draft.arbiter) tags.push(arbiterTag(draft.arbiter));
  if (tags.some((t) => t[0] === "a")) throw new Error("Trade need must not carry a stall a tag");
  return { kind: NOSTR_KIND_NEED, created_at: nowS, tags, content: description };
}

export interface EchoDecision {
  copy: boolean;
  warning: string | null;
}

/** Never auto-copies a 420 arbiter tag unless it is on the fulfiller's own verified list. */
export function fulfillerEchoDecision(
  arbiterPubkey: string | null,
  trusted: readonly string[],
  typedConfirmation = "",
): EchoDecision {
  if (!arbiterPubkey) return { copy: false, warning: null };
  const pk = arbiterPubkey.trim().toLowerCase();
  if (!HEX64.test(pk)) throw new Error("Arbiter pubkey is invalid");
  if (isOperatorPubkey(pk)) throw new Error("KlickyMart operator keys cannot be named as arbiter");
  const own = trusted.map((p) => p.trim().toLowerCase());
  if (own.includes(pk)) return { copy: true, warning: null };
  if (typedConfirmation.trim().toLowerCase() !== pk) {
    throw new Error(UNTRUSTED_ECHO_WARNING);
  }
  return { copy: true, warning: UNTRUSTED_ECHO_WARNING };
}

export function buildTradeFulfillmentEvent(draft: {
  needId: string;
  requesterPubkey: string;
  note: string;
  arbiter?: ArbiterTag | null;
  trusted: readonly string[];
  typedConfirmation?: string;
  bolt11?: string;
}, nowS = Math.floor(Date.now() / 1000)): { event: UnsignedEvent; warning: string | null } {
  const needId = draft.needId.trim().toLowerCase();
  const requester = draft.requesterPubkey.trim().toLowerCase();
  if (!HEX64.test(needId) || !HEX64.test(requester)) throw new Error("Fulfillment reference is invalid");
  const note = cleanText(draft.note, 2000);
  const tags: string[][] = [["e", needId, "", "need"], ["p", requester]];
  let warning: string | null = null;
  if (draft.arbiter) {
    const decision = fulfillerEchoDecision(draft.arbiter.pubkey, draft.trusted, draft.typedConfirmation ?? "");
    warning = decision.warning;
    if (decision.copy) tags.push(arbiterTag(draft.arbiter));
  }
  if (draft.bolt11?.trim()) {
    const invoice = draft.bolt11.trim();
    if (invoice.length > 2048 || CTRL_RE.test(invoice) || /\s/.test(invoice)) throw new Error("Invoice is invalid");
    tags.push(["bolt11", invoice]);
  }
  return { event: { kind: NOSTR_KIND_FULFILLMENT, created_at: nowS, tags, content: note }, warning };
}

export function encodeThreadPair(need: unknown, fulfillment: unknown): string {
  const text = JSON.stringify([need, fulfillment]);
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > ARBITRATION_THREAD_MAX_BYTES) throw new Error("Thread embed exceeds 16 KiB");
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function buildDisputeEvent(draft: {
  needId: string;
  fulfillmentId: string;
  arbiterPubkey: string;
  stage: "escalated" | "withdrawn";
  reason: ArbitrationReason;
  evidenceHash?: string | null;
  referencesDispute?: string | null;
  threadEvents?: readonly [NostrEvent, NostrEvent] | null;
  republishConfirmed?: boolean;
}, nowS = Math.floor(Date.now() / 1000)): UnsignedEvent {
  const needId = draft.needId.trim().toLowerCase();
  const fulfillmentId = draft.fulfillmentId.trim().toLowerCase();
  const arbiter = draft.arbiterPubkey.trim().toLowerCase();
  if (!HEX64.test(needId) || !HEX64.test(fulfillmentId) || !HEX64.test(arbiter)) throw new Error("Dispute reference is invalid");
  if (isOperatorPubkey(arbiter)) throw new Error("KlickyMart operator keys cannot be named as arbiter");
  if (!REASONS.has(draft.reason)) throw new Error("Reason is not a v1 enum");
  if (draft.stage === "escalated" && draft.threadEvents && draft.republishConfirmed !== true) {
    throw new Error(THREAD_REPUBLISH_WARNING);
  }
  let evidence: string | null = null;
  if (draft.evidenceHash?.trim()) {
    evidence = draft.evidenceHash.trim().toLowerCase();
    if (!HEX64.test(evidence)) throw new Error("evidence_hash must be 64 hex");
  }
  const tags: string[][] = [
    ["e", needId, "", "need"],
    ["e", fulfillmentId, "", "fulfillment"],
    ["p", arbiter, "", "arbiter"],
    ["stage", draft.stage],
    ["reason", draft.reason],
    ["L", "klickymart"],
    ["l", "dispute", "klickymart"],
  ];
  if (draft.stage === "withdrawn") {
    const ref = draft.referencesDispute?.trim().toLowerCase() ?? "";
    if (!HEX64.test(ref)) throw new Error("Withdrawal must reference the filer's escalation");
    tags.splice(2, 0, ["e", ref, "", "dispute"]);
  }
  if (evidence) tags.push(["evidence_hash", evidence]);
  if (draft.stage === "escalated" && draft.threadEvents) {
    const [need, fulfillment] = draft.threadEvents;
    if (need.kind !== NOSTR_KIND_NEED || fulfillment.kind !== NOSTR_KIND_FULFILLMENT) throw new Error("Thread pair must be 420 and 421");
    if (need.id !== needId || fulfillment.id !== fulfillmentId) throw new Error("Thread pair ids must match");
    tags.push(["thread", encodeThreadPair(need, fulfillment)]);
  }
  return { kind: NOSTR_KIND_DISPUTE, created_at: nowS, tags, content: "" };
}

/** v1 has no split_bps field. split_pct_requester is the split component of the display tuple. */
export function rulingDisplayTuple(ruling: Pick<ArbitrationRuling, "verdict" | "split_pct_requester" | "rationale" | "evidence_hashes">): string {
  const split_bps = ruling.split_pct_requester ?? "";
  const hashes = [...ruling.evidence_hashes].sort().join(",");
  return [ruling.verdict, split_bps, ruling.rationale, hashes].join("\0");
}

export interface RulingGroup {
  verdict: string;
  split_bps: string | null;
  rationale: string;
  evidence_hashes: string[];
  ids: string[];
}

export function dedupeRulingsForDisplay(rulings: readonly ArbitrationRuling[]): { groups: RulingGroup[]; rationale_differs: boolean } {
  const groups: RulingGroup[] = [];
  for (const ruling of [...rulings].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const key = rulingDisplayTuple(ruling);
    const hit = groups.find((g) => rulingDisplayTuple({
      verdict: g.verdict as ArbitrationRuling["verdict"],
      split_pct_requester: g.split_bps,
      rationale: g.rationale,
      evidence_hashes: g.evidence_hashes,
    }) === key);
    if (hit) hit.ids.push(ruling.id);
    else groups.push({
      verdict: ruling.verdict,
      split_bps: ruling.split_pct_requester,
      rationale: ruling.rationale,
      evidence_hashes: [...ruling.evidence_hashes],
      ids: [ruling.id],
    });
  }
  const byVerdict = new Map<string, Set<string>>();
  for (const group of groups) {
    const set = byVerdict.get(group.verdict) ?? new Set<string>();
    set.add(group.rationale + "\0" + [...group.evidence_hashes].sort().join(","));
    byVerdict.set(group.verdict, set);
  }
  const rationale_differs = [...byVerdict.values()].some((set) => set.size > 1);
  return { groups, rationale_differs };
}

function asThreadEvent(raw: unknown): NostrEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const ev = raw as NostrEvent;
  if (typeof ev.id !== "string" || !HEX64.test(ev.id)) return null;
  if (typeof ev.kind !== "number" || !Array.isArray(ev.tags)) return null;
  if (typeof ev.pubkey !== "string" || typeof ev.sig !== "string") return null;
  if (typeof ev.content !== "string" || typeof ev.created_at !== "number") return null;
  return ev;
}

function markerId(ev: NostrEvent, marker: string): string | null {
  const id = (ev.tags.find((t) => t[0] === "e" && t[3] === marker)?.[1] ?? "").toLowerCase();
  return HEX64.test(id) ? id : null;
}

function profileSlugOf(ev: NostrEvent): string | null {
  const rows = ev.tags.filter((t) => t[0] === "d");
  if (rows.length !== 1 || !SLUG_RE.test(rows[0]?.[1] ?? "")) return null;
  return rows[0]![1]!;
}

function byEventId(events: readonly NostrEvent[]): NostrEvent[] {
  const seen = new Set<string>();
  const out: NostrEvent[] = [];
  for (const ev of events) {
    if (seen.has(ev.id)) continue;
    seen.add(ev.id);
    out.push(ev);
  }
  return out;
}

/** Agreed fulfillment when a thread has more than one signed 421. Undefined when the protocol can pick the only one. */
export function selectTargetFulfillmentId(events: readonly unknown[]): string | undefined {
  const list = events.map(asThreadEvent).filter((ev): ev is NostrEvent => !!ev);
  const fuls = list.filter((ev) => ev.kind === NOSTR_KIND_FULFILLMENT);
  if (fuls.length <= 1) return undefined;
  const needs = list.filter((ev) => ev.kind === NOSTR_KIND_NEED);
  const need = needs.length <= 1 ? needs[0] ?? null : [...needs].sort((a, b) => (a.id < b.id ? -1 : 1))[0]!;
  const needTag = need ? classifyArbiterTags(need.tags) : { status: "none" as const };
  const referenced = new Set<string>();
  for (const ev of list) {
    if (ev.kind !== NOSTR_KIND_DISPUTE && ev.kind !== NOSTR_KIND_ARBITER_RULING && ev.kind !== NOSTR_KIND_ACCEPTANCE) continue;
    const id = markerId(ev, "fulfillment");
    if (id) referenced.add(id);
  }
  const echoes = (ful: NostrEvent): boolean => {
    if (needTag.status !== "ok") return false;
    const tag = classifyArbiterTags(ful.tags);
    return tag.status === "ok"
      && tag.pubkey === needTag.pubkey
      && tag.rail === needTag.rail
      && tag.slug === needTag.slug
      && tag.pinned_id === needTag.pinned_id;
  };
  const score = (ful: NostrEvent): number => (echoes(ful) ? 2 : 0) + (referenced.has(ful.id) ? 1 : 0);
  const ranked = [...fuls].sort((a, b) => {
    const ds = score(b) - score(a);
    if (ds) return ds;
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const best = ranked[0];
  if (!best || score(best) === 0) return undefined;
  return best.id;
}

interface PackedThread {
  events: NostrEvent[];
  overflow: "too_many_rulings" | null;
}

/**
 * Core handshake events are packed strictly ahead of kind 1425.
 * Unparsed, structurally invalid, and wrong-arbiter rulings never take a slot.
 * Distinct bound-arbiter rulings are kept so equivocation survives. If they cannot
 * all fit in the 16-event cap, the pack fails closed instead of evicting 420/421/30424/1424.
 */
function packArbitrationEvents(events: readonly unknown[]): PackedThread {
  const list = byEventId(events.map(asThreadEvent).filter((ev): ev is NostrEvent => !!ev));
  const targetId = selectTargetFulfillmentId(list);
  const needs = list.filter((ev) => ev.kind === NOSTR_KIND_NEED);
  const fuls = list.filter((ev) => ev.kind === NOSTR_KIND_FULFILLMENT);
  const targetFul = (targetId ? fuls.find((ev) => ev.id === targetId) : null) ?? fuls[0] ?? null;
  const needId = targetFul ? markerId(targetFul, "need") : null;
  const need = (needId ? needs.find((ev) => ev.id === needId) : null) ?? needs[0] ?? null;
  const needTag = need ? classifyArbiterTags(need.tags) : { status: "none" as const };
  const fulTag = targetFul ? classifyArbiterTags(targetFul.tags) : { status: "none" as const };
  const boundPk = needTag.status === "ok" ? needTag.pubkey : fulTag.status === "ok" ? fulTag.pubkey : null;
  const boundSlug = needTag.status === "ok" ? needTag.slug : fulTag.status === "ok" ? fulTag.slug : null;
  const pinnedId = needTag.status === "ok" ? needTag.pinned_id : fulTag.status === "ok" ? fulTag.pinned_id : null;

  const siblingFuls = fuls.filter((ev) => ev.id !== targetFul?.id);
  const paymentSiblings = siblingFuls.filter((ev) => requestsPayment(ev));
  const otherSiblings = siblingFuls.filter((ev) => !requestsPayment(ev));
  const acceptances = list.filter((ev) => ev.kind === NOSTR_KIND_ACCEPTANCE);
  const disputes = list.filter((ev) => ev.kind === NOSTR_KIND_DISPUTE);
  const profiles = list.filter((ev) => ev.kind === NOSTR_KIND_ARBITER_PROFILE);
  const pinned = pinnedId ? profiles.filter((ev) => ev.id === pinnedId) : [];
  const sameSlug = boundPk && boundSlug
    ? profiles.filter((ev) => ev.pubkey.toLowerCase() === boundPk && profileSlugOf(ev) === boundSlug)
    : [];
  const newest = [...sameSlug].sort((a, b) => (b.created_at - a.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0] ?? null;
  const profileCore = byEventId([...pinned, ...(newest ? [newest] : [])]);

  const core = byEventId([
    ...needs.filter((ev) => !need || ev.id === need.id),
    ...(targetFul ? [targetFul] : []),
    ...paymentSiblings,
    ...otherSiblings,
    ...acceptances,
    ...profileCore,
    ...disputes,
  ]);

  const parsed: ArbitrationRuling[] = [];
  const byRulingId = new Map<string, NostrEvent>();
  for (const ev of list) {
    if (ev.kind !== NOSTR_KIND_ARBITER_RULING) continue;
    const row = parseArbiterRulingEvent(ev);
    if (!row.ok) continue;
    if (boundPk && row.value.pubkey !== boundPk) continue;
    if (need && row.value.need_id !== need.id) continue;
    if (targetFul && row.value.fulfillment_id !== targetFul.id) continue;
    byRulingId.set(ev.id, ev);
    parsed.push({
      id: row.value.id,
      pubkey: row.value.pubkey,
      created_at: row.value.created_at,
      verdict: row.value.verdict,
      split_pct_requester: row.value.split_pct_requester,
      rail: row.value.rail,
      dispute_id: row.value.dispute_id,
      evidence_hashes: row.value.evidence_hashes,
      rationale: row.value.rationale,
    });
  }
  const distinct: NostrEvent[] = [];
  for (const group of dedupeRulingsForDisplay(parsed).groups) {
    const id = [...group.ids].sort()[0];
    const ev = id ? byRulingId.get(id) : undefined;
    if (ev) distinct.push(ev);
  }

  if (core.length > ARBITRATION_MAX_EVENTS || core.length + distinct.length > ARBITRATION_MAX_EVENTS) {
    return { events: core.slice(0, ARBITRATION_MAX_EVENTS), overflow: "too_many_rulings" };
  }
  return { events: [...core, ...distinct], overflow: null };
}

export function prepareArbitrationBundle(events: readonly unknown[]): unknown[] {
  return packArbitrationEvents(events).events;
}

export function verifyLoadedThread(events: readonly unknown[], nowS = Math.floor(Date.now() / 1000)): ArbitrationThreadResult {
  const packed = packArbitrationEvents(events);
  const targetFulfillmentId = selectTargetFulfillmentId(events);
  const result = verifyArbitrationThread({
    events: packed.events,
    excludedOperatorPubkeys: KLICKYMART_OPERATOR_PUBKEYS,
    nowS,
    ...(targetFulfillmentId ? { targetFulfillmentId } : {}),
  });
  if (!packed.overflow) return result;
  if (result.bound) {
    return {
      ...result,
      error: "too_many_rulings",
      status: "none",
      canonical_ruling: null,
      truncated: true,
      rulings: [],
    };
  }
  if (!result.error || result.error === "multiple_fulfillments") {
    return { ...result, error: "too_many_rulings", truncated: true, canonical_ruling: null, status: "none" };
  }
  return { ...result, truncated: true };
}

/** Relay filters for the pinned 30424 and any newer same-(pubkey, d) profile. */
export function arbitrationProfileFilters(events: readonly unknown[]): Record<string, unknown>[] {
  const pinned = new Set<string>();
  const slugs = new Map<string, Set<string>>();
  for (const ev of events) {
    const row = asThreadEvent(ev);
    if (!row || (row.kind !== NOSTR_KIND_NEED && row.kind !== NOSTR_KIND_FULFILLMENT)) continue;
    const tag = classifyArbiterTags(row.tags);
    if (tag.status !== "ok") continue;
    pinned.add(tag.pinned_id);
    const set = slugs.get(tag.pubkey) ?? new Set<string>();
    set.add(tag.slug);
    slugs.set(tag.pubkey, set);
  }
  const filters: Record<string, unknown>[] = [];
  if (pinned.size) filters.push({ ids: [...pinned], limit: pinned.size });
  for (const [author, ds] of slugs) {
    filters.push({ kinds: [NOSTR_KIND_ARBITER_PROFILE], authors: [author], "#d": [...ds], limit: 20 });
    filters.push({ kinds: [NOSTR_KIND_ARBITER_PROFILE], authors: [author], limit: 20 });
  }
  return filters;
}

export async function fetchArbitrationThread(
  profile: RelayProfile,
  needId: string,
  fetchImpl: (profile: RelayProfile, filters: Record<string, unknown>[]) => Promise<unknown[]> = fetchFilters,
): Promise<NostrEvent[]> {
  const id = needId.trim().toLowerCase();
  const raw = await fetchImpl(profile, [
    { ids: [id], limit: 1 },
    { kinds: [NOSTR_KIND_FULFILLMENT, NOSTR_KIND_ACCEPTANCE, NOSTR_KIND_DISPUTE, NOSTR_KIND_ARBITER_RULING], "#e": [id], limit: 40 },
  ]);
  const events = raw.map(asThreadEvent).filter((ev): ev is NostrEvent => !!ev);
  const filters = arbitrationProfileFilters(events);
  if (!filters.length) return events;
  const extra = await fetchImpl(profile, filters);
  return byEventId([...events, ...extra.map(asThreadEvent).filter((ev): ev is NostrEvent => !!ev)]);
}

export function futureDatedWarning(events: readonly { kind?: number; created_at?: number }[], nowS: number, error: string | null): string | null {
  const lead = nowS + ARBITRATION_FUTURE_SKEW_S;
  const future = events.some((ev) => (ev.kind === 420 || ev.kind === 421) && typeof ev.created_at === "number" && ev.created_at > lead);
  if (error === "future_dated" || future) return FUTURE_DATED_WARNING;
  return null;
}

const PAYMENT_TAGS = new Set(["bolt11", "invoice", "amount", "cashu", "lud16", "lud06", "lnurl"]);

function requestsPayment(ev: { tags?: string[][]; content?: string }): boolean {
  const tags = ev.tags ?? [];
  if (tags.some((t) => PAYMENT_TAGS.has(t[0] ?? ""))) return true;
  return typeof ev.content === "string" && (/lnbc/i.test(ev.content) || /cashu[AB]/i.test(ev.content));
}

export function unmatchedPaymentWarning(events: readonly NostrEvent[], agreedFulfillmentId: string | null): string | null {
  if (!agreedFulfillmentId) return null;
  const fuls = events.filter((ev) => ev.kind === NOSTR_KIND_FULFILLMENT);
  const agreed = fuls.find((ev) => ev.id === agreedFulfillmentId);
  if (!agreed) return null;
  const agreedTag = classifyArbiterTags(agreed.tags);
  if (agreedTag.status !== "ok") return null;
  for (const other of fuls) {
    if (other.id === agreed.id) continue;
    const tag = classifyArbiterTags(other.tags);
    if (tag.status === "ok" && tag.pubkey === agreedTag.pubkey) continue;
    if (requestsPayment(other)) return UNMATCHED_PAYMENT_WARNING;
  }
  return null;
}

export function hasAccepted422(events: readonly NostrEvent[], needId: string | null, fulfillmentId: string | null): boolean {
  if (!needId || !fulfillmentId) return false;
  return events.some((ev) => {
    if (ev.kind !== 422) return false;
    const need = ev.tags.find((t) => t[0] === "e" && t[3] === "need")?.[1];
    const ful = ev.tags.find((t) => t[0] === "e" && t[3] === "fulfillment")?.[1];
    const status = ev.tags.find((t) => t[0] === "status")?.[1] ?? "accepted";
    return need === needId && ful === fulfillmentId && status === "accepted";
  });
}

export function canWithdraw(viewer: string | null, filer: string | null): boolean {
  if (!viewer || !filer) return false;
  return viewer.toLowerCase() === filer.toLowerCase();
}

export interface PrivateEvidenceSigner {
  nip44?: { encrypt?: (pubkey: string, plaintext: string) => Promise<string> };
  signEvent?: (event: UnsignedEvent) => Promise<NostrEvent>;
}

export function signerCanEncrypt(signer: PrivateEvidenceSigner | null): boolean {
  return typeof signer?.nip44?.encrypt === "function";
}

export async function buildPrivateEvidenceWrap(opts: {
  signer: PrivateEvidenceSigner | null;
  arbiterPubkey: string;
  plaintext: string;
  nowS?: number;
}): Promise<{ ok: false; blocked: true; message: string } | { ok: true; event: NostrEvent }> {
  if (!signerCanEncrypt(opts.signer) || !opts.signer?.nip44?.encrypt || !opts.signer.signEvent) {
    return { ok: false, blocked: true, message: PRIVATE_SEND_BLOCKED };
  }
  const arbiter = opts.arbiterPubkey.trim().toLowerCase();
  if (!HEX64.test(arbiter)) return { ok: false, blocked: true, message: PRIVATE_SEND_BLOCKED };
  const plaintext = opts.plaintext.trim();
  if (!plaintext || plaintext.length > 4000) return { ok: false, blocked: true, message: PRIVATE_SEND_BLOCKED };
  const nowS = opts.nowS ?? Math.floor(Date.now() / 1000);
  const rumor = { kind: 14, content: plaintext, tags: [["p", arbiter]], created_at: nowS };
  const sealContent = await opts.signer.nip44.encrypt(arbiter, JSON.stringify(rumor));
  if (!sealContent || sealContent === plaintext) return { ok: false, blocked: true, message: PRIVATE_SEND_BLOCKED };
  const seal = await opts.signer.signEvent({ kind: 13, created_at: nowS, tags: [], content: sealContent });
  const eph = generateSecretKey();
  try {
    const conv = nip44v2.utils.getConversationKey(eph, arbiter);
    const wrapped = nip44v2.encrypt(JSON.stringify(seal), conv);
    const event = finalizeEvent({
      kind: 1059,
      created_at: Math.max(1, nowS - (eph[0]! % 7200)),
      tags: [["p", arbiter]],
      content: wrapped,
    }, eph);
    if (event.content.includes(plaintext)) return { ok: false, blocked: true, message: PRIVATE_SEND_BLOCKED };
    return { ok: true, event };
  } finally {
    eph.fill(0);
  }
}

export interface ArbiterUiState {
  coordinate: string;
  dTag: string;
  owner: string;
  pubkeys: string[];
  profiles: ParsedArbiterProfile[];
  loadedNeed: NostrEvent | null;
  threadEvents: NostrEvent[];
  verification: ArbitrationThreadResult | null;
  verifiedAt: number;
}

export function emptyArbiterUi(storage?: StorageLike): ArbiterUiState {
  const settings = storage ? readArbiterSettings(storage) : { coordinate: "", dTag: DEFAULT_ARBITER_D, pubkeys: [] };
  return {
    coordinate: settings.coordinate,
    dTag: settings.dTag,
    owner: "",
    pubkeys: [],
    profiles: [],
    loadedNeed: null,
    threadEvents: [],
    verification: null,
    verifiedAt: 0,
  };
}

export const arbState: ArbiterUiState = emptyArbiterUi();

export function resetArbiterUi(storage?: StorageLike): void {
  Object.assign(arbState, emptyArbiterUi(storage));
}

function input(name: string, value: string, testid: string, placeholder = ""): HTMLInputElement {
  const node = el("input", { attrs: { name, autocomplete: "off", placeholder } });
  node.value = value;
  node.dataset.testid = testid;
  return node;
}

function disclaimerNode(): HTMLElement {
  return el("p", { className: "km-note", testid: "arb-disclaimer", text: ARBITRATION_DISCLAIMER });
}

export function renderArbitrationPanel(opts: {
  crawlerListCoord: string;
  viewerPubkey: string | null;
  canEncrypt: boolean;
}): HTMLElement {
  const wrap = el("section", { testid: "view-arbitration-panel" });
  wrap.append(el("h2", { text: "Optional WoT Arbitration (ruling-only)" }));
  wrap.append(el("p", { className: "km-muted", text: "This list is read only from your settings and from relays. It is never taken from the page URL, a trade 420, or listing text." }));
  wrap.append(disclaimerNode());

  const settings = el("form", { className: "km-form", attrs: { id: "arb-settings" } });
  settings.append(el("h3", { text: "Trusted Arbiters" }));
  settings.append(el("label", { text: "NIP-51 list coordinate (empty until you set one)" }));
  settings.append(input("coordinate", arbState.coordinate, "arb-list-coord", "30000:<npub-or-hex>:klickymart-arbiters"));
  settings.append(el("label", { text: "Distinct d tag" }));
  settings.append(input("d", arbState.dTag, "arb-list-d", DEFAULT_ARBITER_D));
  const reuse = dTagReuseWarning(arbState.dTag, opts.crawlerListCoord);
  if (reuse) settings.append(el("p", { className: "km-banner", testid: "arb-crawler-d-warning", text: reuse }));
  const ownerHex = arbState.owner || (arbState.coordinate ? null : opts.viewerPubkey);
  settings.append(el("p", { className: "km-badge", testid: "arb-list-owner", text: listOwnerBadge(ownerHex, opts.viewerPubkey) }));
  settings.append(el("p", { className: "km-muted", testid: "arb-list-count", text: `Verified pubkeys: ${arbState.pubkeys.length}` }));
  const load = el("button", { text: "Load Trusted Arbiters", attrs: { type: "button" } });
  load.dataset.testid = "arb-load-list";
  const save = el("button", { text: "Save list settings", attrs: { type: "button" } });
  save.dataset.testid = "arb-save-settings";
  settings.append(load, save);
  if (!arbState.profiles.length) settings.append(el("p", { text: "No verified ruling-only profiles loaded." }));
  for (const profile of rulingOnlyChoices(arbState.pubkeys, arbState.profiles)) {
    const card = el("article", { className: "km-card", testid: "arb-profile-card" });
    card.append(el("h4", { text: profile.name }), el("p", { text: profile.fee_policy }), el("p", { text: `SLA hours: ${profile.sla_hours}` }), el("p", { className: "km-muted", text: profile.pubkey }));
    settings.append(card);
  }
  wrap.append(settings);

  const trade = el("form", { className: "km-form", attrs: { id: "arb-trade-form" } });
  trade.dataset.testid = "arb-trade-form";
  trade.append(el("h3", { text: "Trade need (not a family task)" }));
  trade.append(el("label", { text: "Description" }));
  const desc = el("textarea", { attrs: { name: "description" } });
  desc.dataset.testid = "arb-trade-description";
  trade.append(desc);
  trade.append(el("label", { text: "Counterparty pubkey (optional)" }));
  trade.append(input("counterparty", "", "arb-trade-counterparty"));
  const details = el("details");
  details.dataset.testid = "arb-arbiter-toggle";
  details.append(el("summary", { text: "Optional WoT Arbiter (ruling-only)" }));
  const picker = el("select", { attrs: { name: "arbiter" } });
  picker.dataset.testid = "arb-arbiter-picker";
  picker.append(el("option", { text: "None", attrs: { value: "" } }));
  for (const profile of rulingOnlyChoices(arbState.pubkeys, arbState.profiles)) {
    picker.append(el("option", { text: `${profile.name} (${profile.slug})`, attrs: { value: profile.pubkey } }));
  }
  details.append(el("label", { text: "Arbiter" }), picker);
  const postTrade = el("button", { text: "Sign trade 420", attrs: { type: "button" } });
  postTrade.dataset.testid = "arb-post-trade";
  trade.append(details, postTrade);
  wrap.append(trade);

  const fulfill = el("form", { className: "km-form", attrs: { id: "arb-fulfill-form" } });
  fulfill.append(el("h3", { text: "Fulfillment 421" }));
  fulfill.append(el("label", { text: "Need id" }));
  fulfill.append(input("need", "", "arb-fulfill-need"));
  const loadNeed = el("button", { text: "Load 420", attrs: { type: "button" } });
  loadNeed.dataset.testid = "arb-load-need";
  fulfill.append(loadNeed);
  fulfill.append(el("label", { text: "Note" }));
  const note = el("textarea", { attrs: { name: "note" } });
  note.dataset.testid = "arb-fulfill-note";
  fulfill.append(note);
  if (arbState.loadedNeed) {
    const tag = classifyArbiterTags(arbState.loadedNeed.tags);
    if (tag.status === "ok" && !arbState.pubkeys.includes(tag.pubkey)) {
      fulfill.append(el("p", { className: "km-banner", testid: "arb-echo-warning", text: UNTRUSTED_ECHO_WARNING }));
      fulfill.append(el("label", { text: "Type the arbiter pubkey to confirm" }));
      fulfill.append(input("confirm", "", "arb-echo-confirm"));
    } else if (tag.status === "ok") {
      fulfill.append(el("p", { testid: "arb-echo-ok", text: "This arbiter is in your Trusted Arbiters list and can be copied onto the 421." }));
    }
  }
  const postFul = el("button", { text: "Sign fulfillment 421", attrs: { type: "button" } });
  postFul.dataset.testid = "arb-post-fulfillment";
  fulfill.append(postFul);
  wrap.append(fulfill);

  const thread = el("form", { className: "km-form", attrs: { id: "arb-thread-form" } });
  thread.append(el("h3", { text: "Verify a thread" }));
  thread.append(el("label", { text: "Need id" }));
  thread.append(input("need", "", "arb-thread-need"));
  const verifyBtn = el("button", { text: "Verify from relays", attrs: { type: "button" } });
  verifyBtn.dataset.testid = "arb-verify-thread";
  thread.append(verifyBtn);
  if (arbState.verification) thread.append(renderThreadResult(arbState, opts.viewerPubkey));
  wrap.append(thread);

  if (arbState.verification?.bound && arbState.verification.arbiter_pubkey) {
    wrap.append(renderDisputeActions(arbState, opts));
  }
  return wrap;
}

function renderThreadResult(state: ArbiterUiState, viewer: string | null): HTMLElement {
  const box = el("div", { testid: "arb-thread-result" });
  const verification = state.verification;
  if (!verification) return box;
  const nowS = state.verifiedAt || Math.floor(Date.now() / 1000);
  const future = futureDatedWarning(state.threadEvents, nowS, verification.error);
  if (future) box.append(el("p", { className: "km-banner", testid: "arb-future-warning", text: future }));
  box.append(el("p", { testid: "arb-status", text: verification.status }));
  if (verification.withdrawn_by_filer) box.append(el("p", { testid: "arb-withdrawn-by-filer", text: "withdrawn_by_filer" }));
  if (verification.error) box.append(el("p", { testid: "arb-error", text: verification.error }));
  const boundPk = verification.arbiter_pubkey;
  if (boundPk) {
    box.append(el("p", { testid: "arb-bound-pubkey", text: boundPk }));
    const inList = state.pubkeys.includes(boundPk);
    const pinnedId = verification.pinned_profile_id;
    const profile = pinnedId ? state.profiles.find((p) => p.id === pinnedId) ?? null : null;
    if (inList) {
      const row = el("div", { testid: "arb-in-list" });
      row.append(el("p", { text: IN_LIST_COPY }));
      if (profile) {
        row.append(el("p", { text: profile.name }), el("p", { text: profile.fee_policy }), el("p", { text: `SLA hours: ${profile.sla_hours}` }));
      }
      box.append(row);
    } else {
      box.append(el("p", { className: "km-banner", testid: "arb-not-in-list", text: NOT_IN_LIST_COPY }));
      box.append(el("p", { testid: "arb-not-in-list-note", text: NOT_IN_LIST_NOTE }));
    }
    if (verification.profile_changed) box.append(el("p", { className: "km-banner", testid: "arb-profile-changed", text: PROFILE_CHANGED_COPY }));
  }
  if (verification.status === "arbiter_equivocated") {
    box.append(el("p", { className: "km-arb-equiv", testid: "arb-equivocation", text: EQUIVOCATION_COPY }));
  }
  const deduped = dedupeRulingsForDisplay(verification.rulings);
  if (deduped.rationale_differs || verification.rationale_differs) {
    box.append(el("p", { testid: "arb-rationale-differs", text: "rationale_differs" }));
  }
  if (deduped.groups.length) {
    const side = el("div", { className: "km-arb-side", testid: "arb-ruling-history" });
    for (const group of deduped.groups) {
      const card = el("article", { className: "km-card", testid: "arb-ruling-card" });
      card.append(
        el("p", { text: `Verdict: ${group.verdict}` }),
        el("p", { text: `Split: ${group.split_bps ?? "none"}` }),
        el("p", { text: group.rationale }),
        el("p", { className: "km-muted", text: `${group.ids.length} ruling event${group.ids.length === 1 ? "" : "s"}: ${group.ids.join(", ")}` }),
      );
      side.append(card);
    }
    box.append(side);
  }
  const accepted = hasAccepted422(state.threadEvents, verification.need_id, verification.fulfillment_id);
  if (verification.status === "ruled" && accepted) {
    const both = el("div", { className: "km-arb-side", testid: "arb-ruled-and-accepted" });
    both.append(el("p", { testid: "arb-ruled-note", text: "Status: ruled" }), el("p", { testid: "arb-accepted-422", text: "Accepted fulfillment (422) is also present." }));
    box.append(both, el("p", { text: RULING_DISPLAY_NOTE }));
  } else if (verification.status === "ruled") {
    box.append(el("p", { testid: "arb-ruled-note", text: RULING_DISPLAY_NOTE }));
  }
  const pay = unmatchedPaymentWarning(state.threadEvents, verification.fulfillment_id);
  if (pay) box.append(el("p", { className: "km-banner", testid: "arb-payment-warning", text: pay }));
  box.append(disclaimerNode());
  void viewer;
  return box;
}

function renderDisputeActions(state: ArbiterUiState, opts: { viewerPubkey: string | null; canEncrypt: boolean }): HTMLElement {
  const box = el("form", { className: "km-form", attrs: { id: "arb-escalate-form" } });
  box.append(el("h3", { text: "Dispute" }));
  box.append(el("p", { className: "km-banner", testid: "arb-republish-warning", text: THREAD_REPUBLISH_WARNING }));
  const ack = el("input", { attrs: { type: "checkbox", name: "republish", id: "arb-republish-confirm" } });
  ack.dataset.testid = "arb-republish-confirm";
  const ackLabel = el("label", { text: "I understand the signed 420 and 421 will be public inside the 1424", attrs: { for: "arb-republish-confirm" } });
  box.append(ack, ackLabel);
  const reason = el("select", { attrs: { name: "reason" } });
  reason.dataset.testid = "arb-reason";
  for (const value of ["non_delivery", "not_as_described", "non_payment", "other"] as const) {
    reason.append(el("option", { text: value, attrs: { value } }));
  }
  box.append(el("label", { text: "Reason" }), reason);
  box.append(el("label", { text: "Optional salted evidence hash (64 hex)" }));
  box.append(input("evidence_hash", "", "arb-evidence-hash"));
  const escalate = el("button", { text: "Sign escalation 1424", attrs: { type: "button" } });
  escalate.dataset.testid = "arb-escalate";
  box.append(escalate);
  const filers = state.verification?.disputes.filter((d) => d.stage === "escalated").map((d) => d.pubkey) ?? [];
  if (filers.some((pk) => canWithdraw(opts.viewerPubkey, pk))) {
    const withdraw = el("button", { text: "Withdraw dispute", attrs: { type: "button" } });
    withdraw.dataset.testid = "arb-withdraw";
    box.append(withdraw);
  }
  box.append(el("p", { testid: "arb-private-guidance", text: PRIVATE_EVIDENCE_GUIDANCE }));
  if (!opts.canEncrypt) {
    box.append(el("p", { className: "km-banner", testid: "arb-private-blocked", text: PRIVATE_SEND_BLOCKED }));
  } else {
    const priv = el("textarea", { attrs: { name: "private-evidence" } });
    priv.dataset.testid = "arb-private-evidence";
    const send = el("button", { text: "Send encrypted NIP-17 to arbiter", attrs: { type: "button" } });
    send.dataset.testid = "arb-send-private";
    box.append(el("label", { text: "Private evidence (never published in the 1424)" }), priv, send);
  }
  return box;
}

function formValue(id: string, name: string): string {
  const form = document.getElementById(id);
  if (!(form instanceof HTMLFormElement)) return "";
  const node = form.elements.namedItem(name);
  if (!node || !("value" in node)) return "";
  return String((node as HTMLInputElement).value);
}

function checked(id: string, name: string): boolean {
  const form = document.getElementById(id);
  if (!(form instanceof HTMLFormElement)) return false;
  const node = form.elements.namedItem(name);
  return node instanceof HTMLInputElement && node.checked;
}

function absorbProfiles(events: readonly NostrEvent[]): void {
  const next = new Map(arbState.profiles.map((p) => [p.id, p]));
  for (const ev of events) {
    if (ev.kind !== NOSTR_KIND_ARBITER_PROFILE) continue;
    const parsed = parseArbiterProfileEvent(ev);
    if (parsed.ok) next.set(parsed.value.id, parsed.value);
  }
  arbState.profiles = [...next.values()];
}

async function fetchArbiterProfiles(profile: RelayProfile, pubkeys: readonly string[]): Promise<ParsedArbiterProfile[]> {
  if (!pubkeys.length) return [];
  const raw = await fetchFilters(profile, [{ kinds: [NOSTR_KIND_ARBITER_PROFILE], authors: [...pubkeys].slice(0, 50), limit: 50 }]);
  const out: ParsedArbiterProfile[] = [];
  for (const ev of raw) {
    const parsed = parseArbiterProfileEvent(ev);
    if (parsed.ok) out.push(parsed.value);
  }
  return out;
}

export async function onArbitrationAction(id: string, ctx: {
  profile: RelayProfile;
  viewerPubkey: string | null;
  crawlerListCoord: string;
  storage: StorageLike;
  sign: (draft: UnsignedEvent) => Promise<NostrEvent>;
  publish: (event: NostrEvent) => Promise<void>;
  signer: PrivateEvidenceSigner | null;
}): Promise<string> {
  if (id === "arb-save-settings") {
    arbState.coordinate = formValue("arb-settings", "coordinate").trim();
    arbState.dTag = formValue("arb-settings", "d").trim() || DEFAULT_ARBITER_D;
    ctx.storage.setItem?.(ARBITER_COORD_STORAGE_KEY, arbState.coordinate);
    ctx.storage.setItem?.(ARBITER_D_STORAGE_KEY, arbState.dTag);
    const warn = dTagReuseWarning(arbState.dTag, ctx.crawlerListCoord);
    return warn ?? "Saved Trusted Arbiters settings.";
  }
  if (id === "arb-load-list") {
    const coord = formValue("arb-settings", "coordinate").trim();
    const parts = coord.split(":");
    if (parts[0] !== "30000" || parts.length < 3) throw new Error("Coordinate must be 30000:<pubkey>:<d>");
    const owner = ownerFromCoord(parts[1] ?? "");
    const d = parts.slice(2).join(":");
    if (!owner) throw new Error("List owner must be 64 hex or npub");
    const pubkeys = await loadFollowSet(ctx.profile, owner, d);
    arbState.coordinate = coord;
    arbState.dTag = d;
    arbState.owner = owner;
    arbState.pubkeys = pubkeys.filter((pk) => !isOperatorPubkey(pk));
    arbState.profiles = await fetchArbiterProfiles(ctx.profile, arbState.pubkeys);
    ctx.storage.setItem?.(ARBITER_COORD_STORAGE_KEY, coord);
    ctx.storage.setItem?.(ARBITER_D_STORAGE_KEY, d);
    return `Loaded ${arbState.pubkeys.length} trusted arbiters from relays.`;
  }
  if (id === "arb-post-trade") {
    const selected = formValue("arb-trade-form", "arbiter");
    const choice = rulingOnlyChoices(arbState.pubkeys, arbState.profiles).find((p) => p.pubkey === selected) ?? null;
    if (selected && !choice) throw new Error("Picker only lists ruling-only keys from your verified Trusted Arbiters list");
    const draft = buildTradeNeedEvent({
      description: formValue("arb-trade-form", "description"),
      counterparty: formValue("arb-trade-form", "counterparty"),
      arbiter: choice ? { pubkey: choice.pubkey, rail: ARBITRATION_RAIL, slug: choice.slug, pinned_id: choice.id } : null,
    });
    if (draft.tags.some((t) => t[0] === "a")) throw new Error("Trade need must not carry a stall a tag");
    const signed = await ctx.sign(draft);
    await ctx.publish(signed);
    return "Published trade 420.";
  }
  if (id === "arb-load-need") {
    const needId = formValue("arb-fulfill-form", "need").trim().toLowerCase();
    if (!HEX64.test(needId)) throw new Error("Need id is invalid");
    const raw = await fetchFilters(ctx.profile, [{ ids: [needId], limit: 1 }]);
    const ev = raw.find((item) => item && typeof item === "object" && (item as NostrEvent).id === needId && (item as NostrEvent).kind === 420) as NostrEvent | undefined;
    if (!ev) throw new Error("420 not found on relays");
    arbState.loadedNeed = ev;
    return "Loaded 420. Arbiter echo follows your own list.";
  }
  if (id === "arb-post-fulfillment") {
    const need = arbState.loadedNeed;
    if (!need) throw new Error("Load the 420 first");
    const tag = classifyArbiterTags(need.tags);
    const requester = need.pubkey;
    const built = buildTradeFulfillmentEvent({
      needId: need.id,
      requesterPubkey: requester,
      note: formValue("arb-fulfill-form", "note"),
      arbiter: tag.status === "ok" ? { pubkey: tag.pubkey, rail: tag.rail, slug: tag.slug, pinned_id: tag.pinned_id } : null,
      trusted: arbState.pubkeys,
      typedConfirmation: formValue("arb-fulfill-form", "confirm"),
    });
    const signed = await ctx.sign(built.event);
    await ctx.publish(signed);
    return built.warning ?? "Published fulfillment 421.";
  }
  if (id === "arb-verify-thread") {
    const needId = formValue("arb-thread-form", "need").trim().toLowerCase();
    if (!HEX64.test(needId)) throw new Error("Need id is invalid");
    const events = await fetchArbitrationThread(ctx.profile, needId);
    absorbProfiles(events);
    const nowS = Math.floor(Date.now() / 1000);
    arbState.threadEvents = events;
    arbState.verifiedAt = nowS;
    arbState.verification = verifyLoadedThread(events, nowS);
    const before = ctx.storage.getItem(ARBITER_COORD_STORAGE_KEY);
    if (ctx.storage.setItem && before !== null) ctx.storage.setItem(ARBITER_COORD_STORAGE_KEY, before);
    return `Verified locally. Status: ${arbState.verification.status}.`;
  }
  if (id === "arb-escalate" || id === "arb-withdraw") {
    const verification = arbState.verification;
    if (!verification?.need_id || !verification.fulfillment_id || !verification.arbiter_pubkey) throw new Error("Verify a bound thread first");
    const need = arbState.threadEvents.find((ev) => ev.id === verification.need_id && ev.kind === 420);
    const ful = arbState.threadEvents.find((ev) => ev.id === verification.fulfillment_id && ev.kind === 421);
    if (!need || !ful) throw new Error("Signed 420 and 421 must be in the loaded thread");
    const stage = id === "arb-withdraw" ? "withdrawn" : "escalated";
    const mine = verification.disputes.find((d) => d.stage === "escalated" && d.pubkey === ctx.viewerPubkey) ?? null;
    if (stage === "withdrawn" && !canWithdraw(ctx.viewerPubkey, mine?.pubkey ?? null)) throw new Error("Withdraw is only available to the original filer");
    const draft = buildDisputeEvent({
      needId: verification.need_id,
      fulfillmentId: verification.fulfillment_id,
      arbiterPubkey: verification.arbiter_pubkey,
      stage,
      reason: (formValue("arb-escalate-form", "reason") || "other") as ArbitrationReason,
      evidenceHash: formValue("arb-escalate-form", "evidence_hash"),
      referencesDispute: stage === "withdrawn" ? mine?.id ?? null : null,
      threadEvents: stage === "escalated" ? [need, ful] : null,
      republishConfirmed: stage !== "escalated" || checked("arb-escalate-form", "republish"),
    });
    if (draft.content !== "") throw new Error("Public dispute content must stay empty");
    const signed = await ctx.sign(draft);
    const parsed = parseDisputeEvent(signed);
    if (!parsed.ok) throw new Error(parsed.message);
    await ctx.publish(signed);
    return stage === "withdrawn" ? "Published withdrawal." : "Published escalation.";
  }
  if (id === "arb-send-private") {
    const arbiter = arbState.verification?.arbiter_pubkey;
    if (!arbiter) throw new Error("No bound arbiter");
    const plaintext = formValue("arb-escalate-form", "private-evidence");
    const built = await buildPrivateEvidenceWrap({ signer: ctx.signer, arbiterPubkey: arbiter, plaintext });
    if (!built.ok) return built.message;
    await ctx.publish(built.event);
    return "Sent encrypted private evidence to the arbiter.";
  }
  return "";
}

export function disputeReferencesBoundArbiter(draft: UnsignedEvent, bound: string): boolean {
  const tagged = draft.tags.find((t) => t[0] === "p" && t[3] === "arbiter")?.[1] ?? "";
  return tagged === bound;
}
