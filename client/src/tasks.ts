/** Family Task Board buckets & v1.1 recurring blueprints. Ten-key Sybil claims cannot close a task. */

import { npubEncode } from "nostr-tools/nip19";
import {
  deriveTaskState,
  type DerivedTaskState,
  type ParsedTaskAcceptance,
  type ParsedTaskFulfillment,
  type ParsedTaskNeed,
} from "@klickymart/protocol";
import { el } from "./dom.js";
import { lightningQrDataUrl } from "./qr.js";

export interface TaskBucket {
  need: ParsedTaskNeed;
  derived: DerivedTaskState;
  followedClaims: ParsedTaskFulfillment[];
  collapsedClaims: ParsedTaskFulfillment[];
}

export interface RecurringBlueprint {
  key: string;
  template: ParsedTaskNeed;
  recur: string;
  hasActiveInstance: boolean;
  dueToMint: boolean;
  instanceCount: number;
}

export function bucketTask(
  need: ParsedTaskNeed,
  fulfillments: readonly ParsedTaskFulfillment[],
  acceptances: readonly ParsedTaskAcceptance[],
  follows: ReadonlySet<string>,
  onPublicRelay: boolean,
  allowedWorkers?: ReadonlySet<string> | null,
): TaskBucket {
  const hasAllowlist = Boolean(allowedWorkers && allowedWorkers.size > 0);
  const derived = deriveTaskState(
    need,
    fulfillments,
    acceptances,
    hasAllowlist ? { allowedWorkers: allowedWorkers! } : undefined,
  );
  const followedClaims = derived.valid_fulfillments.filter((f) => follows.has(f.pubkey.toLowerCase()) || follows.has(f.pubkey));
  const others = derived.valid_fulfillments.filter((f) => !follows.has(f.pubkey.toLowerCase()) && !follows.has(f.pubkey));
  return {
    need,
    derived,
    followedClaims,
    // When a board declares an explicit worker allowlist, non-allowed keys were already dropped above;
    // allowed workers are shown directly rather than collapsed as stranger spam.
    collapsedClaims: !hasAllowlist && onPublicRelay ? others : [],
  };
}

export function bucketTasks(
  needs: readonly ParsedTaskNeed[],
  fulfillments: readonly ParsedTaskFulfillment[],
  acceptances: readonly ParsedTaskAcceptance[],
  follows: ReadonlySet<string>,
  onPublicRelay: boolean,
  allowedWorkers?: ReadonlySet<string> | null,
): { open: TaskBucket[]; submitted: TaskBucket[]; completed: TaskBucket[] } {
  const open: TaskBucket[] = [];
  const submitted: TaskBucket[] = [];
  const completed: TaskBucket[] = [];
  for (const need of needs) {
    const row = bucketTask(need, fulfillments, acceptances, follows, onPublicRelay, allowedWorkers);
    if (row.derived.state === "completed") completed.push(row);
    else if (row.derived.state === "submitted") submitted.push(row);
    else open.push(row);
  }
  return { open, submitted, completed };
}

function blueprintKey(need: ParsedTaskNeed): string {
  return `${need.stall_owner.toLowerCase()}:${need.stall_d.toLowerCase()}:${need.title.trim().toLowerCase()}|${(need.recur ?? "").trim().toLowerCase()}`;
}

/** Extract deduplicated relay-synced recurring task blueprints from verified owner-signed 420s.
 *  Relays never auto-sign; the parent's client uses these blueprints to 1-click mint fresh 420 instances. */
export function extractRecurringBlueprints(
  needs: readonly ParsedTaskNeed[],
  fulfillments: readonly ParsedTaskFulfillment[],
  acceptances: readonly ParsedTaskAcceptance[],
  allowedWorkers?: ReadonlySet<string> | null,
): RecurringBlueprint[] {
  const hasAllowlist = Boolean(allowedWorkers && allowedWorkers.size > 0);
  const groups = new Map<string, ParsedTaskNeed[]>();
  for (const need of needs) {
    if (!need.recur) continue;
    // Defensive check: only the 30420 stall owner's 420s can form blueprints on that board.
    if (need.pubkey.toLowerCase() !== need.stall_owner.toLowerCase()) continue;
    const key = blueprintKey(need);
    const list = groups.get(key) ?? [];
    list.push(need);
    groups.set(key, list);
  }

  const out: RecurringBlueprint[] = [];
  for (const [key, group] of groups.entries()) {
    const sorted = [...group].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const template = sorted[0]!;
    let hasActiveInstance = false;
    for (const item of sorted) {
      const derived = deriveTaskState(
        item,
        fulfillments,
        acceptances,
        hasAllowlist ? { allowedWorkers: allowedWorkers! } : undefined,
      );
      if (derived.state === "open" || derived.state === "submitted") {
        hasActiveInstance = true;
        break;
      }
    }
    out.push({
      key,
      template,
      recur: template.recur!,
      hasActiveInstance,
      dueToMint: !hasActiveInstance,
      instanceCount: sorted.length,
    });
  }

  return out.sort((a, b) =>
    b.template.created_at - a.template.created_at
    || (a.template.id < b.template.id ? -1 : a.template.id > b.template.id ? 1 : 0),
  );
}

export function userFacingPayout(tags: readonly (readonly string[])[]): string | null {
  const payout = tags.find((t) => t[0] === "payout");
  const rail = payout?.[1]?.toLowerCase() ?? null;
  if (
    tags.some((t) => t[0] === "method" && t[1] === "lightning")
    || rail === "zap" || rail === "preimage" || rail === "lightning"
  ) return "lightning";
  return rail;
}

export interface ClaimView {
  claim: ParsedTaskFulfillment;
  followed: boolean;
  collapsed: boolean;
  /** First followed claim. Never a backdated stranger claim. */
  primary: boolean;
  /** Approve is never pre-bound. The owner picks a claim explicitly. */
  autoSelected: false;
}

function byNewest(a: ParsedTaskFulfillment, b: ParsedTaskFulfillment): number {
  return b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Followed claims first. Strangers are never the primary or auto-selected target. */
export function claimViews(row: TaskBucket): ClaimView[] {
  const followed = [...row.followedClaims].sort(byNewest);
  const followedIds = new Set(followed.map((c) => c.id));
  const nonFollowed = (row.collapsedClaims.length
    ? row.collapsedClaims
    : row.derived.valid_fulfillments.filter((f) => !followedIds.has(f.id))
  ).slice().sort(byNewest);
  const collapse = row.collapsedClaims.length > 0;
  return [
    ...followed.map((claim, i) => ({ claim, followed: true, collapsed: false, primary: i === 0, autoSelected: false as const })),
    ...nonFollowed.map((claim) => ({ claim, followed: false, collapsed: collapse, primary: false, autoSelected: false as const })),
  ];
}

export function formatClaimLine(claim: ParsedTaskFulfillment, followed: boolean): string {
  const npub = npubEncode(claim.pubkey);
  const when = new Date(claim.created_at * 1000).toISOString();
  const scope = followed ? "followed" : "non-followed";
  return `${scope} claim by ${npub} at ${when}: ${claim.note}`;
}

function approveForm(need: ParsedTaskNeed, claim: ParsedTaskFulfillment): HTMLFormElement {
  const form = el("form", { className: "km-form", attrs: { id: `approve-${need.id}-${claim.id}` } });
  form.dataset.testid = "approve-paid";
  form.dataset.need = need.id;
  form.dataset.fulfillment = claim.id;
  form.dataset.worker = claim.pubkey;
  form.dataset.autoSelected = "false";
  const npub = npubEncode(claim.pubkey);
  const rail = el("select", { attrs: { name: "rail" } });
  for (const [value, label] of [["cash", "cash"], ["allowance", "allowance"], ["lightning", "lightning"], ["cashu", "cashu"]] as const) {
    rail.append(el("option", { text: label, attrs: { value } }));
  }
  const proof = el("input", { attrs: { name: "proof", placeholder: "note, lightning: invoice, LUD-16, or preimage", autocomplete: "off" } });
  proof.addEventListener("input", () => {
    const prev = form.querySelector("img");
    if (prev) prev.remove();
    const url = lightningQrDataUrl(proof.value);
    if (!url) return;
    const img = el("img", { attrs: { alt: "Lightning payment QR" } });
    img.dataset.testid = "lightning-qr";
    img.src = url;
    form.append(img);
  });
  form.append(
    el("h4", { text: "Approve & Mark Paid (422)" }),
    el("p", { testid: "approve-target", text: `Approve & Mark Paid for ${npub} — ${claim.note}` }),
    rail,
    proof,
    el("button", { text: "Approve & Mark Paid", attrs: { type: "submit" } }),
  );
  return form;
}

function claimBlock(view: ClaimView, canApprove: boolean, need: ParsedTaskNeed): HTMLElement {
  const block = el("div", { testid: "claim-row" });
  block.dataset.claim = view.claim.id;
  block.dataset.worker = view.claim.pubkey;
  block.dataset.primary = view.primary ? "true" : "false";
  block.dataset.followed = view.followed ? "true" : "false";
  block.dataset.autoSelected = "false";
  block.append(el("p", { testid: "claim-note", text: formatClaimLine(view.claim, view.followed) }));
  if (canApprove) block.append(approveForm(need, view.claim));
  return block;
}

/** Every claim shows npub, note, and timestamp. Approve buttons are per claim and never default to the oldest. */
export function renderClaimBlocks(row: TaskBucket, canApprove: boolean): HTMLElement {
  const box = el("div", { testid: "claim-section" });
  const views = claimViews(row);
  for (const view of views.filter((v) => !v.collapsed)) box.append(claimBlock(view, canApprove, row.need));
  const hidden = views.filter((v) => v.collapsed);
  if (hidden.length) {
    const details = el("details", { testid: "non-followed-disclosure" });
    details.append(el("summary", { text: `${hidden.length} claims from keys you do not follow` }));
    for (const view of hidden) details.append(claimBlock(view, canApprove, row.need));
    box.append(details);
  }
  return box;
}
