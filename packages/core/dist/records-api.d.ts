import type { IndexRow } from "./index-mem.js";
import type { CoreEnricher } from "./enricher.js";
export interface CompactRecord {
    d: string;
    name: string | null;
    url: string;
    status: string;
    ag: number | null;
    co: number | null;
    ease: number | null;
    tos: string | null;
    btc: number | null;
    btc_any: boolean;
    pay: {
        online: string[];
        instore: string[];
        unscoped: string[];
        all: string[];
        no: string[];
    };
    ar: string[];
    evidence: Record<string, unknown>;
    ts: number;
    v: string;
    record: string;
    /** present only for agent-native stores (2026-10-30) */
    agent_native?: Record<string, unknown>;
}
export declare function parseRaw(raw_json: string): Record<string, unknown>;
export declare function recordUrl(origin: string, d: string): string;
export declare function merchantUrl(origin: string, d: string): string;
export declare function rowToCompact(row: IndexRow, origin: string, enricher?: CoreEnricher): CompactRecord;
export declare function acceptsBitcoin(row: IndexRow): boolean;
export declare function computeStats(rows: IndexRow[]): Record<string, unknown>;
export declare function payLabel(code: string): string;
/** Display labels for a merchant's pay codes, de-duplicated by label (a code can sit in online and in-store lists). */
export declare function uniquePayLabels(codes: readonly string[]): string[];
export declare function suggestDomains(rows: IndexRow[], domain: string, limit?: number): string[];
