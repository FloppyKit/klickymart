/** Unsigned event templates. The signer (NIP-07 or NIP-46) adds id and sig. No secret keys here. */

import { decode } from "nostr-tools/nip19";
import {
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_NEED,
  NOSTR_KIND_OFFER,
  NOSTR_KIND_STALL,
  offerToNip99Template,
  type Nip99ExportInput,
} from "@klickymart/protocol";

const HEX64 = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CTRL_RE = /[\r\n\x00-\x1f\u007f]/;

export const MAX_STALL_WORKERS = 50;

export interface UnsignedEvent {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export interface StallDraft {
  d: string;
  name: string;
  offer: string;
  place: string;
  when: string;
  pay: string;
  link: string;
  country: string;
  metro: string;
  /** Optional v1.1 worker allowlist (64-hex or npub1... keys). */
  workers?: string[];
  created_at?: number;
}

export interface OfferDraft {
  d: string;
  stallD: string;
  ownerPubkey: string;
  name: string;
  price: string;
  note: string;
  link: string;
  category: string;
  tags: string[];
  created_at?: number;
}

export interface TaskDraft {
  stallD: string;
  ownerPubkey: string;
  title: string;
  description: string;
  reward: string;
  due: string;
  /** Optional v1.1 recurring blueprint cadence (e.g. daily, weekly, biweekly, monthly). */
  recur?: string;
  created_at?: number;
}

function clean(raw: string, max: number): string | null {
  const s = raw.trim();
  if (!s || s.length > max || CTRL_RE.test(s)) return null;
  return s;
}

export function normalizeWorkerPubkey(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (HEX64.test(s.toLowerCase())) return s.toLowerCase();
  if (s.toLowerCase().startsWith("npub1")) {
    try {
      const dec = decode(s);
      if (dec.type === "npub" && typeof dec.data === "string" && HEX64.test(dec.data.toLowerCase())) {
        return dec.data.toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function parseWorkerInput(raw: string): string[] {
  const items = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const item of items) {
    const pk = normalizeWorkerPubkey(item);
    if (!pk) throw new Error(`Invalid worker key: ${item}`);
    if (!out.includes(pk)) out.push(pk);
    if (out.length > MAX_STALL_WORKERS) throw new Error(`At most ${MAX_STALL_WORKERS} workers allowed per board`);
  }
  return out;
}

export function buildStallEvent(draft: StallDraft, nowS = Math.floor(Date.now() / 1000)): UnsignedEvent {
  const d = draft.d.trim().toLowerCase();
  if (!SLUG_RE.test(d)) throw new Error("Task Board slug is invalid");
  const name = clean(draft.name, 80);
  const offer = clean(draft.offer, 160);
  const place = clean(draft.place, 80);
  const when = clean(draft.when, 80);
  const pay = clean(draft.pay, 120);
  const country = draft.country.trim().toLowerCase();
  if (!name || !offer || !place || !when || !pay || !/^[a-z]{2}$/.test(country)) {
    throw new Error("Task Board fields are incomplete");
  }
  const link = draft.link.trim() ? clean(draft.link, 200) : null;
  if (draft.link.trim() && !link) throw new Error("Link is invalid");
  const metro = draft.metro.trim() ? clean(draft.metro, 64) : null;
  if (draft.metro.trim() && !metro) throw new Error("Metro is invalid");
  if (metro && country !== "us") throw new Error("Metro is only used for the US");

  const tags: string[][] = [["d", d]];
  const seenWorkers = new Set<string>();
  for (const raw of draft.workers ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const pk = normalizeWorkerPubkey(trimmed);
    if (!pk) throw new Error(`Invalid worker key: ${trimmed}`);
    if (seenWorkers.has(pk)) continue;
    if (seenWorkers.size >= MAX_STALL_WORKERS) throw new Error(`At most ${MAX_STALL_WORKERS} workers allowed per board`);
    seenWorkers.add(pk);
    tags.push(["p", pk, "", "worker"]);
  }

  return {
    kind: NOSTR_KIND_STALL,
    created_at: draft.created_at ?? nowS,
    tags,
    content: JSON.stringify({ name, offer, place, when, pay, link, country, metro }),
  };
}

export function buildOfferEvent(draft: OfferDraft, nowS = Math.floor(Date.now() / 1000)): UnsignedEvent {
  const d = draft.d.trim().toLowerCase();
  const stallD = draft.stallD.trim().toLowerCase();
  const owner = draft.ownerPubkey.trim().toLowerCase();
  if (!SLUG_RE.test(d) || !SLUG_RE.test(stallD) || !HEX64.test(owner)) throw new Error("Offer identity is invalid");
  const name = clean(draft.name, 80);
  const price = clean(draft.price, 32);
  const category = draft.category.trim().toLowerCase();
  if (!name || !price || !SLUG_RE.test(category)) throw new Error("Offer fields are incomplete");
  const note = draft.note.trim() ? clean(draft.note, 140) : null;
  if (draft.note.trim() && !note) throw new Error("Offer note is invalid");
  const link = draft.link.trim() ? clean(draft.link, 200) : null;
  if (draft.link.trim() && !link) throw new Error("Offer link is invalid");
  const tags = draft.tags.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2 && t.length <= 32 && !CTRL_RE.test(t));
  return {
    kind: NOSTR_KIND_OFFER,
    created_at: draft.created_at ?? nowS,
    tags: [["d", d], ["a", `${NOSTR_KIND_STALL}:${owner}:${stallD}`]],
    content: JSON.stringify({ name, price, note, link, category, tags }),
  };
}

export function buildNip99ExportEvent(
  offer: Nip99ExportInput,
  nowS = Math.floor(Date.now() / 1000),
): UnsignedEvent {
  return offerToNip99Template(offer, nowS);
}

export function buildTaskNeedEvent(draft: TaskDraft, nowS = Math.floor(Date.now() / 1000)): UnsignedEvent {
  const stallD = draft.stallD.trim().toLowerCase();
  const owner = draft.ownerPubkey.trim().toLowerCase();
  if (!SLUG_RE.test(stallD) || !HEX64.test(owner)) throw new Error("Task Board reference is invalid");
  const title = clean(draft.title, 120);
  const description = draft.description.trim();
  if (!title || !description || description.length > 2000 || CTRL_RE.test(description)) throw new Error("Task title or description is invalid");
  const tags: string[][] = [["a", `${NOSTR_KIND_STALL}:${owner}:${stallD}`], ["title", title]];
  const reward = draft.reward.trim() ? clean(draft.reward, 80) : null;
  const due = draft.due.trim() ? clean(draft.due, 64) : null;
  const recurRaw = (draft.recur ?? "").trim();
  const recur = recurRaw ? clean(recurRaw.toLowerCase(), 64) : null;
  if (draft.reward.trim() && !reward) throw new Error("Reward text is invalid");
  if (draft.due.trim() && !due) throw new Error("Due note is invalid");
  if (recurRaw && !recur) throw new Error("Recurrence note is invalid");
  if (reward) tags.push(["reward", reward]);
  if (due) tags.push(["due", due]);
  if (recur) tags.push(["recur", recur]);
  return { kind: NOSTR_KIND_NEED, created_at: draft.created_at ?? nowS, tags, content: description };
}

export function buildRepostTaskEvent(source: {
  stall_d: string;
  pubkey: string;
  title: string;
  description: string;
  reward: string | null;
  due: string | null;
  recur?: string | null;
  created_at?: number;
}, nowS = Math.floor(Date.now() / 1000)): UnsignedEvent {
  const created = Math.max(nowS, (source.created_at ?? 0) + 1);
  return buildTaskNeedEvent({
    stallD: source.stall_d,
    ownerPubkey: source.pubkey,
    title: source.title,
    description: source.description,
    reward: source.reward ?? "",
    due: source.due ?? "",
    recur: source.recur ?? "",
    created_at: created,
  }, created);
}

export function buildTaskClaimEvent(needId: string, ownerPubkey: string, note: string, nowS = Math.floor(Date.now() / 1000)): UnsignedEvent {
  const need = needId.trim().toLowerCase();
  const owner = ownerPubkey.trim().toLowerCase();
  if (!HEX64.test(need) || !HEX64.test(owner)) throw new Error("Claim reference is invalid");
  const text = note.trim();
  if (!text || text.length > 2000 || CTRL_RE.test(text)) throw new Error("Completion note is invalid");
  return {
    kind: NOSTR_KIND_FULFILLMENT,
    created_at: nowS,
    tags: [["e", need, "", "need"], ["p", owner]],
    content: text,
  };
}

export type PayoutChoice = "cash" | "allowance" | "lightning" | "cashu";

/** Map the rail-agnostic selector onto protocol payout tags. lightning stays a user-facing mark. */
export function payoutTags(rail: PayoutChoice, proof: string): string[][] {
  const cleanProof = proof.trim();
  if (cleanProof.length > 512 || CTRL_RE.test(cleanProof)) throw new Error("Payout note is invalid");
  if (rail === "lightning") {
    const protocolRail = /^[0-9a-f]{64}$/i.test(cleanProof) ? "preimage" : "zap";
    const tags = [["payout", protocolRail, cleanProof], ["method", "lightning"]];
    return cleanProof ? tags : [["payout", "zap"], ["method", "lightning"]];
  }
  if (rail !== "cash" && rail !== "allowance" && rail !== "cashu") throw new Error("Unknown payout rail");
  return cleanProof ? [["payout", rail, cleanProof]] : [["payout", rail]];
}

export function buildTaskAcceptanceEvent(opts: {
  needId: string;
  fulfillmentId: string;
  workerPubkey: string;
  rail: PayoutChoice;
  proof: string;
  note: string;
  created_at?: number;
}, nowS = Math.floor(Date.now() / 1000)): UnsignedEvent {
  const need = opts.needId.trim().toLowerCase();
  const ful = opts.fulfillmentId.trim().toLowerCase();
  const worker = opts.workerPubkey.trim().toLowerCase();
  if (!HEX64.test(need) || !HEX64.test(ful) || need === ful || !HEX64.test(worker)) throw new Error("Approval reference is invalid");
  const note = opts.note.trim();
  if (note.length > 2000 || CTRL_RE.test(note)) throw new Error("Approval note is invalid");
  return {
    kind: NOSTR_KIND_ACCEPTANCE,
    created_at: opts.created_at ?? nowS,
    tags: [
      ["e", need, "", "need"],
      ["e", ful, "", "fulfillment"],
      ["p", worker],
      ...payoutTags(opts.rail, opts.proof),
    ],
    content: note,
  };
}
