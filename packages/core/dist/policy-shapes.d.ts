/**
 * R11-002: shape validation for crawler-supplied policy arrays. Used at ingest (normalize) and at render
 * (policiesOf), so a malformed record (e.g. return_restrictions: [null]) drops the bad entries instead of crashing.
 */
export type ReturnRestriction = {
    kind: string;
    q: string;
    url?: string;
};
export type ConflictingSource = {
    days: number;
    q: string;
    url?: string;
};
/** null when not an array (not extracted); otherwise only the valid entries. */
export declare function cleanRestrictions(v: unknown): ReturnRestriction[] | null;
export declare function cleanConflicts(v: unknown): ConflictingSource[] | null;
/** Returns a copy of policies with both arrays cleaned (absent stays absent; non-arrays are removed). */
export declare function cleanPolicies(p: unknown): Record<string, unknown> | null;
/** Ingest-side: a raw record with policies cleaned (policies that are not an object are dropped). */
export declare function sanitizeRawPolicies<T extends Record<string, unknown>>(raw: T): T;
