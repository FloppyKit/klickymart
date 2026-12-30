export interface NostrEvent {
    id: string;
    pubkey: string;
    created_at: number;
    kind: number;
    tags: string[][];
    content: string;
    sig: string;
}
export type VerifyResult = {
    ok: true;
} | {
    ok: false;
    reason: string;
};
export type ParseResult<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    code: string;
    message: string;
};
export declare function nostrEventId(ev: Pick<NostrEvent, "pubkey" | "created_at" | "kind" | "tags" | "content">): string;
export declare function verifyNostrEvent(ev: unknown, expectedKind?: number): VerifyResult;
export declare function normalizeDomain(raw: string): string | null;
export declare function sameDomainHttpsUrl(rawUrl: unknown, expectedDomain: string): string | null;
export interface ParsedCrawlRecord {
    id: string;
    pubkey: string;
    created_at: number;
    domain: string;
    namespace: string;
    status: string;
    labels: string[];
    record: Record<string, unknown>;
}
/** Unknown tags, including optional inert tls_proof, are not read here. inspectTlsProof shape-checks that tag and always leaves tls_proof_verified false. */
export declare function parseCrawlRecordEvent(ev: unknown, opts?: {
    acceptLegacyNamespace?: boolean;
}): ParseResult<ParsedCrawlRecord>;
export interface ParsedStall {
    id: string;
    pubkey: string;
    created_at: number;
    d: string;
    name: string;
    offer: string;
    place: string;
    when: string;
    pay: string;
    link: string | null;
    country: string;
    metro: string | null;
    /** Additive v1.1 worker allowlist extracted from ["p", "<64-hex>", "<relay-hint>?", "worker"] tags. */
    workers: string[];
}
export declare function parseStallEvent(ev: unknown): ParseResult<ParsedStall>;
export interface ParsedStallOffer {
    id: string;
    pubkey: string;
    created_at: number;
    d: string;
    stall_d: string;
    name: string;
    price: string;
    note: string | null;
    link: string | null;
    category: string;
    tags: string[];
}
export declare function parseStallOfferEvent(ev: unknown): ParseResult<ParsedStallOffer>;
export interface MerchantOfferEntry {
    name: string;
    price: number;
    currency: string;
    url: string;
    sku: string | null;
    gtin: string | null;
    mpn: string | null;
    brand: string | null;
    stock: string | null;
    condition: string | null;
}
export interface VerifiedMerchantManifest {
    domain: string;
    pubkey: string;
    updated_at: string;
    payload_sha256: string;
    offers: MerchantOfferEntry[];
}
export declare function verifyMerchantOffersManifest(rawJson: string, expectedDomainRaw: string, activeClaimPubkeys: ReadonlySet<string>, nowMs?: number): ParseResult<VerifiedMerchantManifest>;
export interface ParsedTaskNeed {
    id: string;
    pubkey: string;
    created_at: number;
    stall_coord: string;
    stall_owner: string;
    stall_d: string;
    title: string;
    description: string;
    reward: string | null;
    due: string | null;
    /** Additive v1.1 recurring blueprint hint (relays never auto-sign; client uses it to 1-click mint fresh 420s). */
    recur: string | null;
}
export declare function parseTaskNeedEvent(ev: unknown): ParseResult<ParsedTaskNeed>;
export interface ParsedTaskFulfillment {
    id: string;
    pubkey: string;
    created_at: number;
    need_id: string;
    owner_pubkey: string;
    note: string;
}
export declare function parseTaskFulfillmentEvent(ev: unknown): ParseResult<ParsedTaskFulfillment>;
export interface ParsedTaskAcceptance {
    id: string;
    pubkey: string;
    created_at: number;
    need_id: string;
    fulfillment_id: string;
    payout_rail: string | null;
    payout_proof: string | null;
    note: string;
}
/** Unknown tags, including optional inert tls_proof, do not complete or pay a loop. inspectTlsProof never sets tls_proof_verified. */
export declare function parseTaskAcceptanceEvent(ev: unknown): ParseResult<ParsedTaskAcceptance>;
export interface DerivedTaskState {
    state: "open" | "submitted" | "completed";
    need_id: string;
    owner_pubkey: string;
    valid_fulfillments: ParsedTaskFulfillment[];
    acceptance: ParsedTaskAcceptance | null;
}
/** Deterministic stall-task state reducer (zero central DB, ten-key Sybil-proof):
 *  - Only a valid 422 signed by `need.pubkey` referencing `need.id` and a matching 421 moves the task to "completed".
 *  - Non-author 422s are ignored completely.
 *  - Optional `allowedWorkers` (from NIP-02 follows in v1 or 30420 worker p-tags in v1.1) filters 421 claims. */
export declare function deriveTaskState(need: ParsedTaskNeed, fulfillments: readonly ParsedTaskFulfillment[], acceptances: readonly ParsedTaskAcceptance[], opts?: {
    allowedWorkers?: ReadonlySet<string>;
}): DerivedTaskState;
export interface ParsedScoutNeed {
    id: string;
    pubkey: string;
    created_at: number;
    domain: string;
    scope: "basic" | "checkout" | "402" | "offers";
    reward: string | null;
    max_age_s: number | null;
}
/** Freshness probe. Does not accept stall tasks: kind must be 30425, not 420. */
export declare function parseScoutNeedEvent(ev: unknown): ParseResult<ParsedScoutNeed>;
export interface ParsedScoutFulfillment {
    id: string;
    pubkey: string;
    created_at: number;
    need_id: string;
    requester_pubkey: string;
    record_coord: string;
    need_coord: string;
    domain: string;
}
/** Links a scout's own 31420 to the 30425 need it answers. Signer must be the coordinate pubkey. */
export declare function parseScoutFulfillmentEvent(ev: unknown): ParseResult<ParsedScoutFulfillment>;
export declare function parseStoreSuggestionEvent(ev: unknown): ParseResult<{
    id: string;
    pubkey: string;
    domain: string;
    categories: string[];
}>;
export declare function parseDomainClaimEvent(ev: unknown): ParseResult<{
    id: string;
    pubkey: string;
    domain: string;
}>;
export declare function parseEndpointBindingEvent(ev: unknown): ParseResult<{
    id: string;
    pubkey: string;
    d: string;
    endpoints: Record<string, unknown>;
}>;
