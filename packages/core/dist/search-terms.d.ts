export declare function queryTokens(q: string): string[];
/** Tokens for an offer: its words plus concept tokens implied by known product lines (e.g. QuietComfort = ANC over-ear). */
export declare function offerTokens(name: string, brand?: string | null): Set<string>;
/** How many query tokens an offer covers. */
export declare function coverage(qt: string[], ot: Set<string>): number;
