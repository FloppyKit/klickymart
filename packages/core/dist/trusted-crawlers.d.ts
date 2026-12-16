import type { RecordRow } from "./normalize.js";
/** Canonical FloppyKitMapBot public key (hex). Not a secret. */
export declare const DEFAULT_CRAWLER_PUBKEY_HEX = "3ac44bd91d4a0544403a0dfe4edc468c0f4e1ec8a26f2b2f58e979abe34d3242";
/** Parse a comma/whitespace-separated list of 64-hex pubkeys in operator priority order. */
export declare function parseTrustedCrawlers(raw: string | undefined | null, fallbackToDefault?: boolean): string[];
export declare function discoverCrawlerPubkeyHex(rows: RecordRow[]): string | null;
export interface CrawlEventCandidate {
    id: string;
    pubkey: string;
    created_at: number;
    d: string;
}
/**
 * NIP-01 addressable tie-break for a single (pubkey, d) pair:
 * higher created_at wins; on exact created_at tie, lexicographically lower id wins.
 */
export declare function isNewerReplaceable(candidate: Pick<CrawlEventCandidate, "id" | "created_at">, current: Pick<CrawlEventCandidate, "id" | "created_at">): boolean;
/**
 * Select one winning event per domain from a set of verified kind-31420 events:
 * 1. Reject any event whose pubkey is not in trustedCrawlers (Sybil defense).
 * 2. Deduplicate each (pubkey, d) using strict NIP-01 tie-breaking.
 * 3. Across multiple trusted crawlers for the same domain, pick deterministically by:
 *    operator trust-list order first (index 0 beats index 1), else newer created_at, else lower id.
 *    No global reputation score; tips and claims never affect selection.
 */
export declare function selectBestCrawlEvents<T extends CrawlEventCandidate>(events: readonly T[], trustedCrawlers: readonly string[]): Map<string, T>;
/** NIP-51 Follow Set kind used for curated trusted-crawler lists (`30000:<owner>:<d>`). */
export declare const NOSTR_KIND_FOLLOW_SET = 30000;
export interface Nip51Coordinate {
    kind: 30000;
    pubkey: string;
    d: string;
    raw: string;
}
/** Parse a NIP-51 kind-30000 coordinate (`30000:<64-hex-pubkey>:<d-tag>`). */
export declare function parseNip51Coordinate(raw: string | undefined | null): Nip51Coordinate | null;
export interface FollowSetCandidate {
    id: string;
    kind: number;
    pubkey: string;
    created_at: number;
    tags: readonly (readonly string[])[];
}
/**
 * Pick the winning NIP-51 kind-30000 follow-set event for (ownerPubkey, dTag):
 * - Rejects any author != ownerPubkey (Sybil defense).
 * - Uses strict NIP-01 addressable tie-breaking (highest created_at, lowest id).
 * Caller MUST verify BIP-340 event signatures before passing events here.
 */
export declare function selectBestFollowSetEvent<T extends FollowSetCandidate>(events: readonly T[], ownerPubkey: string, dTag: string): T | null;
/** Extract ordered unique 64-hex crawler pubkeys from a verified NIP-51 follow-set event. */
export declare function extractFollowSetPubkeys(event: Pick<FollowSetCandidate, "tags">, maxPubkeys?: number): string[];
/** Merge two ordered trusted-crawler lists preserving primary priority first. */
export declare function mergeTrustedCrawlers(primary: readonly string[], secondary: readonly string[], maxPubkeys?: number): string[];
