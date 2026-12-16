/** Optional NIP-99 (kind 30402) classified listing interop bridge.
 *  Zero Cloudflare / platform dependencies. Never alters ranking or loads external images. */
import { NOSTR_KIND_NIP99_LISTING } from "./kinds.js";
import { type ParseResult } from "./verify.js";
export interface ParsedNip99Listing {
    id: string;
    pubkey: string;
    created_at: number;
    d: string;
    title: string;
    summary: string | null;
    price_amount: string | null;
    price_currency: string | null;
    price_frequency: string | null;
    price_display: string | null;
    location: string | null;
    status: "active" | "sold";
    tags: string[];
    content: string;
}
export interface BridgedNip99Offer {
    source: "nip99";
    id: string;
    pubkey: string;
    created_at: number;
    d: string;
    name: string;
    price: string;
    note: string | null;
    location: string | null;
    status: "active" | "sold";
    category: string;
    tags: string[];
}
export interface Nip99ExportInput {
    d: string;
    name: string;
    price: string;
    note?: string | null;
    link?: string | null;
    category: string;
    tags?: readonly string[];
    location?: string | null;
    created_at?: number;
}
export interface UnsignedNip99Event {
    kind: typeof NOSTR_KIND_NIP99_LISTING;
    created_at: number;
    tags: string[][];
    content: string;
}
/** Verify and parse a NIP-99 kind-30402 classified listing. Ignores image tags by design. */
export declare function parseNip99ListingEvent(ev: unknown): ParseResult<ParsedNip99Listing>;
/** Map a verified NIP-99 listing onto a read-only KlickyMart shelf item (never a rank boost). */
export declare function nip99ToOfferView(listing: ParsedNip99Listing, validCategories?: ReadonlySet<string>): BridgedNip99Offer;
/** Best-effort parser from KlickyMart human price string into NIP-99 [amount, currency]. */
export declare function parsePriceForNip99(raw: string): [string, string] | null;
/** Build an unsigned NIP-99 (kind 30402) export event from a KlickyMart 30421 offer.
 *  Never emits image tags; validates any https link before placing it in content. */
export declare function offerToNip99Template(offer: Nip99ExportInput, nowS?: number): UnsignedNip99Event;
