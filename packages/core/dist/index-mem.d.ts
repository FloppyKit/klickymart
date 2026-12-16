import type { RecordRow } from "./normalize.js";
/** Packed row for in-memory filtering */
export interface IndexRow {
    idx: number;
    d: string;
    name: string | null;
    status: string;
    status_code: number;
    ts: number;
    ag: number | null;
    co: number | null;
    ease: number | null;
    guest: number | null;
    tos: string | null;
    kyc: string | null;
    btc: number | null;
    btc_any: number | null;
    cat_mask: number;
    pay_any: number;
    pay_online: number;
    pay_instore: number;
    pay_unscoped: number;
    pay_no: number;
    ar_mask: number;
    raw_json: string;
}
export interface SnapshotMeta {
    version: string;
    source: string;
    count: number;
    ts_min: number;
    ts_max: number;
    crawler_pubkey_hex?: string | null;
}
export interface Snapshot {
    version: string;
    source: string;
    rows: IndexRow[];
    meta: SnapshotMeta;
}
export declare function rowsToSnapshot(rows: RecordRow[], version: string, source: string): Snapshot;
export declare function snapshotFromJson(text: string): Snapshot;
export declare function snapshotToJson(snap: Snapshot): string;
