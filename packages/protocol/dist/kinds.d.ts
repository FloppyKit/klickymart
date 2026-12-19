/** KlickyMart Nostr protocol constants (single source of truth).
 *  Zero Cloudflare / platform dependencies — safe in browsers, Workers, Node, Bun, and Deno. */
/** Addressable crawl observation of one commerce site, keyed by d = canonical domain. */
export declare const NOSTR_KIND_CRAWL_RECORD = 31420;
/** Canonical NIP-32 label namespace for KlickyMart crawl-record tags (locked 2026-12-07). */
export declare const NIP_CRAWL_NAMESPACE = "klickymart";
/** Historical placeholder namespace accepted for read compatibility on pre-migration 31420 events. */
export declare const LEGACY_CRAWL_NAMESPACES: readonly ["nip-xx"];
/** All accepted crawl-record NIP-32 namespaces when reading events from relays. */
export declare const ALL_CRAWL_NAMESPACES: readonly ["klickymart", "nip-xx"];
/** Handshake kinds (regular events): need / task (420), fulfillment / claim (421), acceptance / review (422). */
export declare const NOSTR_KIND_NEED = 420;
export declare const NOSTR_KIND_FULFILLMENT = 421;
export declare const NOSTR_KIND_ACCEPTANCE = 422;
/** Community store suggestion (regular event, one note per suggestion). */
export declare const NOSTR_KIND_STORE_SUGGESTION = 1420;
/** Domain-claim signature (regular event; paired with live DNS TXT or page proof). */
export declare const NOSTR_KIND_DOMAIN_CLAIM = 1423;
/** Addressable person-posted stall card or chore/task board, keyed by d = author slug. */
export declare const NOSTR_KIND_STALL = 30420;
/** Addressable person-posted stall offer on the signer's own 30420 stall card (single purpose only). */
export declare const NOSTR_KIND_OFFER = 30421;
/** Addressable store endpoint binding (M2 provisional, off by default). */
export declare const NOSTR_KIND_ENDPOINT_BINDING = 30422;
/** Addressable domain-hosted merchant catalog manifest commitment (`/.well-known/klickymart-offers.json`).
 *  Separated from 30421 stall offers (locked 2026-12-07) so relay REQ filters stay unambiguous. */
export declare const NOSTR_KIND_MERCHANT_OFFERS = 30423;
/** Addressable scout freshness need, keyed by d = canonical domain (NIP-01 replace per requester+domain).
 *  Not kind 420: stall tasks, handshake needs, and watch drafts already use 420. Reward text is informational
 *  and carries zero ranking weight. Do not add this kind to unfiltered relay catch-up filters. */
export declare const NOSTR_KIND_SCOUT_NEED = 30425;
/** Regular scout fulfillment linking a signed 31420 observation to a 30425 scout-need.
 *  Not kind 421: stall and handshake fulfillments already use 421. Zero ranking weight. */
export declare const NOSTR_KIND_SCOUT_FULFILLMENT = 1426;
/** Addressable arbiter profile (d = slug). Ruling-only v1. Not inserted into KLICKYMART_NOSTR_KINDS:
 *  site protocol-kit requires a top-level schema file per map value and asserts exactly 12 of those files. */
export declare const NOSTR_KIND_ARBITER_PROFILE = 30424;
/** Regular dispute escalation or filer withdrawal. Kind is below 10000 so relays keep history. */
export declare const NOSTR_KIND_DISPUTE = 1424;
/** Regular arbiter ruling. Kind is below 10000 so a later note cannot replace an earlier ruling. */
export declare const NOSTR_KIND_ARBITER_RULING = 1425;
/** Standard NIP-99 classified listing kind (optional interop bridge; never alters native ranking). */
export declare const NOSTR_KIND_NIP99_LISTING = 30402;
export declare const RECORD_SCHEMA_VERSION = "0.5-draft";
export declare const MERCHANT_OFFERS_SCHEMA = "klickymart-offers/1";
export declare const MERCHANT_OFFERS_PATH = "/.well-known/klickymart-offers.json";
export declare const MERCHANT_OFFERS_D_PREFIX = "klickymart-offers:";
export declare const MERCHANT_OFFER_LIMITS: {
    readonly maxBytes: number;
    readonly maxOffers: 500;
    readonly maxNameLen: 200;
    readonly maxUrlLen: 500;
    readonly maxBrandLen: 120;
    readonly maxCodeLen: 64;
    readonly maxSkewFutureS: 600;
    readonly maxAgeS: number;
};
/** All active and provisional KlickyMart kinds for discovery docs (`/.well-known/klickymart.json`). */
export declare const KLICKYMART_NOSTR_KINDS: {
    readonly crawl_record: 31420;
    readonly need: 420;
    readonly fulfillment: 421;
    readonly acceptance: 422;
    readonly store_suggestion: 1420;
    readonly domain_claim: 1423;
    readonly stall: 30420;
    readonly stall_offer: 30421;
    readonly endpoint_binding: 30422;
    readonly merchant_offers: 30423;
    readonly scout_need: 30425;
    readonly scout_fulfillment: 1426;
};
