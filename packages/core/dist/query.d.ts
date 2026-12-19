import type { CoreEnricher } from "./enricher.js";
import type { IndexRow, Snapshot } from "./index-mem.js";
export declare const SUB_CODES: string[];
export interface QueryParams {
    q?: string;
    status?: string[];
    reachable?: boolean;
    btc?: number | null;
    btc_min?: number;
    btc_any?: boolean;
    pay?: string[];
    pay_all?: string[];
    pay_group?: string;
    scope?: "online" | "instore" | "unscoped" | "any";
    no_ar?: string[];
    ar?: string[];
    ag_min?: number;
    co_min?: number;
    ease_min?: number;
    /** guest=1: drops stores known to require an account, keeps unknown (guest null) after confirmed-guest ones.
     * guest=0: only stores known to require an account. guest_strict (guest=confirmed): only stores CONFIRMED to allow
     * guest checkout (row.guest === 1); unknown and account-required stores are both dropped. */
    guest?: number;
    guest_strict?: boolean;
    tos?: string;
    kyc?: string;
    cat?: string[];
    category?: string;
    /** GO 5.7: finer subcategory (signed `sub`), landed-cost signals */
    sub?: string;
    ship_pre?: number;
    btc_indirect?: number;
    ships_us?: number;
    free_ship_max?: number;
    /** agent-native stores (2026-10-30) */
    agent_native?: number;
    an_cat?: string;
    rail_status?: string;
    bolt11_no_browser?: 1;
    /** ready=1: crawled, and (guest true with co>=2 and no checkout blocker, or verified bolt11_no_browser), and an observed pay method or verified l402/x402 rail. Not a score. */
    ready?: 1;
    protocol?: string[];
    sort?: string[];
    limit?: number;
    cursor?: string;
}
export interface QueryResult {
    total: number;
    count: number;
    next: string | null;
    items: IndexRow[];
    filter_ms: number;
}
/** Documented /q params (GO-KM-D1-SCANS: the edge cache builds its key from exactly these). */
export declare const KNOWN_PARAMS: Set<string>;
export declare function validateQueryParams(searchParams: URLSearchParams, enricher?: CoreEnricher): {
    ok: true;
    params: QueryParams;
} | {
    ok: false;
    param: string;
    message: string;
};
export declare function querySnapshot(snap: Snapshot, params: QueryParams, enricher?: CoreEnricher): QueryResult;
