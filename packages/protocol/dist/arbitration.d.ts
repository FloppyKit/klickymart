/** Ruling-only arbitration primitives. Pure: no I/O, no rank, no trust oracle.
 *  Handshake marks are recomputed here so this package never imports the worker. */
import { type NostrEvent, type ParseResult } from "./verify.js";
export declare const ARBITRATION_RAIL: "ruling-only";
export declare const ARBITRATION_MAX_EVENTS = 16;
export declare const ARBITRATION_THREAD_MAX_BYTES: number;
export declare const ARBITRATION_DISPUTE_EMBED_MAX_BYTES: number;
export declare const ARBITRATION_MAX_DISPUTES = 6;
export declare const ARBITRATION_MAX_RULINGS = 4;
/** created_at may lead the verifier clock by at most this many seconds. */
export declare const ARBITRATION_FUTURE_SKEW_S = 600;
export declare const KLICKYMART_OPERATOR_PUBKEYS: readonly string[];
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
export type ArbiterTagClass = {
    status: "none";
} | {
    status: "multiple_arbiter_tags";
} | {
    status: "malformed_arbiter_tag";
} | ({
    status: "ok";
} & ArbiterTag);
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
    embedded: {
        need: NostrEvent;
        fulfillment: NostrEvent;
    } | null;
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
    embedded_dispute: ParsedDispute | null;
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
    embedded_dispute_used: boolean;
    /** Set when valid disputes or agreeing rulings exceed the fail-closed caps. */
    truncated: boolean;
    /** Present only when 2+ agreeing rulings were compared. */
    rationale_differs?: boolean;
}
export interface ArbitrationThreadResult extends ArbitrationBinding {
    bindings: ArbitrationBinding[];
}
export interface VerifyArbitrationInput {
    events: readonly unknown[];
    targetNeedId?: string;
    targetFulfillmentId?: string;
    excludedOperatorPubkeys?: readonly string[];
    /** Verifier clock in unix seconds. Defaults to Math.floor(Date.now() / 1000). */
    nowS?: number;
    /** Optional sync signature hook. verifyArbitrationThread memoizes it by event id. */
    verifySignature?: (ev: NostrEvent) => boolean;
}
export interface ParseOpts {
    verifySignature?: (ev: NostrEvent) => boolean;
    excludedOperatorPubkeys?: readonly string[];
}
export declare function authenticateEvent(ev: unknown, verifySignature?: (ev: NostrEvent) => boolean): NostrEvent | null;
/** Classify the optional arbiter tag. Extra tags never affect handshake validity. */
export declare function classifyArbiterTags(tags: readonly string[][]): ArbiterTagClass;
export declare function parseArbiterProfileEvent(ev: unknown, opts?: ParseOpts): ParseResult<ParsedArbiterProfile>;
export declare function parseDisputeEvent(ev: unknown, opts?: ParseOpts): ParseResult<ParsedDispute>;
export declare function parseArbiterRulingEvent(ev: unknown, opts?: ParseOpts): ParseResult<ParsedRuling>;
export declare function verifyArbitrationThread(input: VerifyArbitrationInput): ArbitrationThreadResult;
