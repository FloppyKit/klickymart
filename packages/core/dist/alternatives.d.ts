import { COARSE_CATEGORIES, SUBCATEGORIES } from "./vocab.js";
export { COARSE_CATEGORIES, SUBCATEGORIES };
/** CASCADE GO 5.6: "Where else can my agent buy this?" Index-only; never crawls. */
import type { Snapshot } from "./index-mem.js";
import type { CoreEnricher } from "./enricher.js";
export declare const MAJOR_RETAILERS: Set<string>;
export declare function resolveSub(input: string): {
    sub: string;
    category: string;
} | null;
export declare function subsFor(raw: Record<string, unknown>): string[];
export declare function categoriesFor(d: string, raw?: Record<string, unknown>, enricher?: CoreEnricher): string[];
export declare function resolveCategory(input: string, enricher?: CoreEnricher): string | null;
export interface AltParams {
    domain?: string;
    category?: string;
    sub?: string;
    pay?: string;
    guest?: boolean; /** B4: guest=confirmed = confirmed guest checkout only (guest true); unknown is dropped too */
    guest_strict?: boolean;
    limit?: number;
    include_indirect?: boolean;
    include_blocked?: boolean;
}
export declare function findAlternatives(snap: Snapshot, origin: string, p: AltParams, enricher?: CoreEnricher): {
    ok: false;
    message: string;
    body?: undefined;
} | {
    ok: true;
    body: {
        from: string | null;
        categories: string[];
        sub: null;
        filters: {
            guest_strict?: boolean | undefined;
            pay: string | null;
            guest: boolean;
        };
        count: number;
        total: number;
        items: never[];
        turned_away: never[];
        turned_away_note: string;
        note: string;
        valid_categories: string[];
        valid_subs: ("gift-cards" | "audio" | "computers" | "phones" | "tv-video" | "cameras" | "gaming" | "wearables" | "smart-home" | "appliances" | "networking" | "accessories" | "wholesale" | "handbags")[];
    };
    message?: undefined;
} | {
    ok: true;
    body: {
        turned_away: {
            d: string;
            name: string | null;
            status: string;
            reason: string | null;
            record: string;
        }[];
        turned_away_note: string;
        blocked_hint?: string | undefined;
        ranking: string;
        note: string;
        items: {
            agent_native?: Record<string, unknown> | null | undefined;
            evidence: string;
            record: string;
            btc_indirect?: unknown;
            btc_note?: string | undefined;
            btc_route?: string | undefined;
            ease: number | null;
            pay: string[];
            agent_access: number | null;
            checkout: number | null;
            guest: boolean | null;
            btc_grade: number | null;
            d: string;
            name: string | null;
            url: string;
            verdict: string;
            categories: string[];
            sub: string[];
            sub_match: string | null;
            major_retailer: boolean;
            agent_ordering: string | null;
        }[];
        include_blocked: boolean;
        blocked_excluded: string[];
        blocked_excluded_n: number;
        indirect_hint?: string | undefined;
        btc_semantics?: string | undefined;
        indirect_excluded?: string[] | undefined;
        sub_note?: string | undefined;
        from: string | null;
        categories: string[];
        sub: string | null;
        filters: {
            include_indirect?: boolean | undefined;
            guest_strict?: boolean | undefined;
            pay: string | null;
            guest: boolean;
        };
        count: number;
        total: number;
        valid_categories?: undefined;
        valid_subs?: undefined;
    };
    message?: undefined;
};
