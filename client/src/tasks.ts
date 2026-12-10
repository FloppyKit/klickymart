/** Family Task Board buckets. Ten-key Sybil claims cannot close a task. */

import {
  deriveTaskState,
  type DerivedTaskState,
  type ParsedTaskAcceptance,
  type ParsedTaskFulfillment,
  type ParsedTaskNeed,
} from "@klickymart/protocol";

export interface TaskBucket {
  need: ParsedTaskNeed;
  derived: DerivedTaskState;
  followedClaims: ParsedTaskFulfillment[];
  collapsedClaims: ParsedTaskFulfillment[];
}

export function bucketTask(
  need: ParsedTaskNeed,
  fulfillments: readonly ParsedTaskFulfillment[],
  acceptances: readonly ParsedTaskAcceptance[],
  follows: ReadonlySet<string>,
  onPublicRelay: boolean,
): TaskBucket {
  const derived = deriveTaskState(need, fulfillments, acceptances);
  const followedClaims = derived.valid_fulfillments.filter((f) => follows.has(f.pubkey.toLowerCase()) || follows.has(f.pubkey));
  const others = derived.valid_fulfillments.filter((f) => !follows.has(f.pubkey.toLowerCase()) && !follows.has(f.pubkey));
  return {
    need,
    derived,
    followedClaims: onPublicRelay ? followedClaims : derived.valid_fulfillments,
    collapsedClaims: onPublicRelay ? others : [],
  };
}

export function bucketTasks(
  needs: readonly ParsedTaskNeed[],
  fulfillments: readonly ParsedTaskFulfillment[],
  acceptances: readonly ParsedTaskAcceptance[],
  follows: ReadonlySet<string>,
  onPublicRelay: boolean,
): { open: TaskBucket[]; submitted: TaskBucket[]; completed: TaskBucket[] } {
  const open: TaskBucket[] = [];
  const submitted: TaskBucket[] = [];
  const completed: TaskBucket[] = [];
  for (const need of needs) {
    const row = bucketTask(need, fulfillments, acceptances, follows, onPublicRelay);
    if (row.derived.state === "completed") completed.push(row);
    else if (row.derived.state === "submitted") submitted.push(row);
    else open.push(row);
  }
  return { open, submitted, completed };
}

export function userFacingPayout(tags: readonly (readonly string[])[]): string | null {
  if (tags.some((t) => t[0] === "method" && t[1] === "lightning")) return "lightning";
  const payout = tags.find((t) => t[0] === "payout");
  return payout?.[1] ?? null;
}
