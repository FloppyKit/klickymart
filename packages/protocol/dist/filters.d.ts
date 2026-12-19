export interface NostrFilter {
    kinds?: number[];
    authors?: string[];
    since?: number;
    until?: number;
    limit?: number;
    [tagFilter: `#${string}`]: string[] | undefined;
}
/** Query crawl records (31420). Note: Nostr relays evaluate multiple values inside one "#l" array as OR,
 *  so pass at most one selective label in `label` and filter any additional labels client-side. */
export declare function buildCrawlRecordFilter(opts?: {
    domain?: string;
    authors?: string[];
    label?: string;
    tags?: string[];
    includeLegacyNamespace?: boolean;
    since?: number;
    limit?: number;
}): NostrFilter;
/** Query a stall/chore board (30420) together with its person offers (30421), stall tasks (420),
 *  and 421/422 responses referencing the board owner (does not require optional #a on 421/422). */
export declare function buildStallBoardFilters(opts: {
    ownerPubkey: string;
    stallSlug: string;
    since?: number;
    limit?: number;
}): NostrFilter[];
/** Query 421 fulfillments and 422 acceptances directly by 420 need event IDs (#e), without requiring #a tags. */
export declare function buildTaskResponsesFilter(needIds: readonly string[], opts?: {
    since?: number;
    limit?: number;
}): NostrFilter;
/** Query domain-hosted merchant offers manifests (kind 30423) for one domain or trusted pubkeys. */
export declare function buildMerchantOffersFilter(opts?: {
    domain?: string;
    authors?: string[];
    since?: number;
    limit?: number;
}): NostrFilter;
/** O(1) catch-up filters for core KlickyMart kinds (never expands domain catalogs into #r/#a arrays).
 *  Scout kinds 30425/1426 are intentionally absent so a freshness flood cannot advance stall catch-up. */
export declare function buildCoreCatchupFilters(since: number): NostrFilter[];
/** Scout-need subscription. Always scoped to #L=klickymart. Optional #d. Authors capped at 200.
 *  Not used by buildCoreCatchupFilters or Worker relay ingest. */
export declare function buildScoutNeedFilter(opts?: {
    domain?: string;
    authors?: string[];
    since?: number;
    limit?: number;
}): NostrFilter;
/** Query optional NIP-99 (kind 30402) classified listings for interop display. */
export declare function buildNip99ListingsFilter(opts?: {
    authors?: string[];
    tags?: string[];
    since?: number;
    limit?: number;
}): NostrFilter;
