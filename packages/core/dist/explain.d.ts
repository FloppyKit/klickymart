/** GO 5.7: explain verdicts (why), agent-ordering policy, checkout depth provenance and landed-cost signals. Pure, from raw records. */
import type { IndexRow } from "./index-mem.js";
export interface Why {
    code: string;
    msg?: string;
    http?: number;
    url?: string;
    robots_line?: string;
    robots_group?: string;
    tos_q?: string;
    tos_url?: string;
    q?: string;
    cause?: string;
    checked?: number;
    retry?: number;
}
export interface AgentPolicy {
    v: string;
    summary: string;
    ev: {
        url: string;
        kind: string;
        q: string;
    }[];
    ua_rule?: string;
    checked?: number;
}
export interface Ship {
    pre_pay: boolean | null;
    ships_us: boolean | null;
    free_min_usd: number | null;
    pre_pay_ev?: Record<string, unknown>;
    ships_us_ev?: {
        url: string;
        q: string;
    };
    free_min_ev?: {
        url: string;
        q: string;
    };
}
export declare function whyOf(raw: Record<string, unknown>): (Why & {
    checked_date: string | null;
    retry_date: string | null;
}) | null;
export declare function agentPolicyOf(raw: Record<string, unknown>): AgentPolicy | null;
export declare function shipOf(raw: Record<string, unknown>): Ship;
export declare const CHECKOUT_STAGE_REACHED: readonly ["none", "browse", "product", "cart", "checkout", "payment"];
export type CheckoutStageReached = (typeof CHECKOUT_STAGE_REACHED)[number];
/** form-gate is the probe vocabulary's "not a block" (a field the probe does not fill). none means the probe recorded no blocker. */
export declare const NOT_A_CHECKOUT_BLOCKER: Set<string>;
export declare function firstBlockerKind(raw: Record<string, unknown>): string | null;
export declare function checkoutStageReached(raw: Record<string, unknown>): CheckoutStageReached | null;
export interface AgentReadiness {
    ready: boolean;
    guest_confirmed: true | false | null;
    checkout_stage_reached: CheckoutStageReached | null;
    first_blocker: string | null;
    shipping_shown_before_pay: true | false | null;
    no_browser_pay: boolean;
}
/** Factual summary for /check and compact /q. ready matches GET /q?ready=1. No numeric score. null stays null. */
export declare function agentReadiness(row: {
    status: string;
    guest: number | null;
    co: number | null;
}, raw: Record<string, unknown>, signals?: {
    no_browser_pay?: boolean;
    verified_paid_rail?: boolean;
}): AgentReadiness;
/** One source of truth for the headline store facts; every endpoint (check, alternatives, offers, MCP) uses this. */
export declare function storeFacts(row: IndexRow): {
    checkout: number | null;
    co: number | null;
    agent_access: number | null;
    guest: boolean | null;
    btc_grade: number | null;
    btc: number | null;
};
export declare function checkoutOf(row: IndexRow, raw: Record<string, unknown>): {
    guest: boolean | null;
    guest_source: string | null;
    guest_evidence: {
        url: string;
        q: string;
    } | null;
    agent_access: number | null;
    probe: {
        step_reached: string | null;
        stopped_at: string | null;
        note: string | null;
        date: string | null;
    } | null;
    scale: string;
    steps_note?: string | undefined;
    co: number | null;
    steps_count: number | null;
    steps: {
        n: number;
        stage: string;
        url: string | null;
        action: string | null;
        status: {} | null;
    }[];
    steps_src: string | null;
};
/**
 * When the newest probe failed with a network error, co is null for that probe only. Expose the last good probe
 * (checkout_map.last_good, carried forward by the crawler) instead of silently dropping it, plus the retry date.
 */
export declare function networkStaleness(row: IndexRow, raw: Record<string, unknown>): {};
/** One-line plain-English verdict summary an agent can show its user. */
export declare function verdictSummary(row: IndexRow, raw: Record<string, unknown>): string;
/** Probe blockers that mean an agent's guest checkout is actually stopped (pages load, checkout does not). */
export declare const CHECKOUT_BLOCKING_KINDS: Set<string>;
export type CheckVerdict = "reachable" | "checkout-blocked" | "agents-not-welcome" | "blocked-tos" | "error";
/**
 * One derivation for the /check verdict so the verdict never contradicts the blocker or the terms.
 * - crawled + bot-wall/http-refusal first_blocker -> "checkout-blocked" (pages_reachable stays true).
 * - crawled + agent_policy (terms restrict agent orders) -> verdict "reachable" for pages, but primary_reason = terms,
 *   and any probe blocker is marked secondary.
 */
/** Probe outcomes that say nothing about the store's checkout (the probe or network failed). */
export declare const UNTESTED_KINDS: Set<string>;
/** True when the probe actually established how far a guest checkout gets. */
export declare const checkoutKnown: (row: IndexRow, raw: Record<string, unknown>) => boolean;
export declare function deriveVerdict(row: IndexRow, raw: Record<string, unknown>): {
    verdict: CheckVerdict;
    pages_reachable: boolean;
    verdict_reason: string;
    primary_reason: {
        source: "terms" | "checkout-probe" | "crawl" | "none";
        kind: string;
        detail: string;
    };
};
export declare function checkExtras(row: IndexRow, raw: Record<string, unknown>): {
    checkout_map: CheckoutMap | {
        first_blocker: {
            secondary: boolean;
            secondary_note: string;
            kind: string;
            url?: string | null;
            evidence?: string | null;
        };
        stage: string | null;
        steps: {
            n: number;
            stage: string;
            url?: string | null;
            status?: number | null;
        }[];
        checked_at?: string | null;
        retries?: number;
    } | null;
    agentpay: Record<string, unknown>[];
    policies: {
        return_days_src: string;
        return_days_note: string;
        return_restrictions: any[] | null;
        conflicting_sources: any[] | null;
    } | null;
    trust: Record<string, unknown> | null;
    promos: any[];
    ucp: Record<string, unknown> | null;
    offers_observed: number | null;
    seed_source: string | null;
    fields_checked_at: Record<string, string> | null;
    summary: string;
    reason: (Why & {
        checked_date: string | null;
        retry_date: string | null;
    }) | null;
    agent_ordering: {
        policy: string;
        summary: string;
        evidence: {
            url: string;
            kind: string;
            q: string;
        }[];
        ua_rule: string | null;
    } | null;
    landed_cost: Ship;
    categories: any[] | null;
    sub: any[] | null;
};
export declare function renderWhy(raw: Record<string, unknown>): string;
export declare function renderAgentPolicy(raw: Record<string, unknown>): string;
export declare function renderCheckoutDetail(row: IndexRow, raw: Record<string, unknown>): string;
export interface CheckoutMap {
    stage: string | null;
    first_blocker: {
        kind: string;
        url?: string | null;
        evidence?: string | null;
    } | null;
    steps: {
        n: number;
        stage: string;
        url?: string | null;
        status?: number | null;
    }[];
    checked_at?: string | null;
    retries?: number;
}
export declare function checkoutMapOf(raw: Record<string, unknown>): CheckoutMap | null;
export declare function policiesOf(raw: Record<string, unknown>): Record<string, unknown> | null;
/**
 * /check view of policies: return_days is a SUMMARY of the standard window, never the whole policy. Always carries
 * return_days_src (the page it came from), return_restrictions[] and conflicting_sources[] (from the crawler's
 * deterministic extraction; null = not extracted for this record yet, [] = extracted and none found).
 */
export declare function policiesView(raw: Record<string, unknown>): {
    return_days_src: string;
    return_days_note: string;
    return_restrictions: any[] | null;
    conflicting_sources: any[] | null;
} | null;
export declare function trustOf(raw: Record<string, unknown>): Record<string, unknown> | null;
export declare function agentpayOf(raw: Record<string, unknown>): Record<string, unknown>[];
export declare function v5Extras(raw: Record<string, unknown>): {
    checkout_map: CheckoutMap | null;
    agentpay: Record<string, unknown>[];
    policies: {
        return_days_src: string;
        return_days_note: string;
        return_restrictions: any[] | null;
        conflicting_sources: any[] | null;
    } | null;
    trust: Record<string, unknown> | null;
    promos: any[];
    ucp: Record<string, unknown> | null;
    offers_observed: number | null;
    seed_source: string | null;
    fields_checked_at: Record<string, string> | null;
};
export declare function renderV5(raw: Record<string, unknown>): string;
