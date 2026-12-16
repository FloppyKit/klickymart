import { discoverCrawlerPubkeyHex } from "./trusted-crawlers.js";
export function rowsToSnapshot(rows, version, source) {
    const indexRows = rows.map((r, idx) => ({
        idx,
        d: r.d,
        name: r.name,
        status: r.status,
        status_code: r.status_code,
        ts: r.ts,
        ag: r.ag,
        co: r.co,
        ease: r.ease,
        guest: r.guest,
        tos: r.tos,
        kyc: r.kyc,
        btc: r.btc,
        btc_any: r.btc_any,
        cat_mask: r.cat_mask,
        pay_any: r.pay_any,
        pay_online: r.pay_online,
        pay_instore: r.pay_instore,
        pay_unscoped: r.pay_unscoped,
        pay_no: r.pay_no,
        ar_mask: r.ar_mask,
        raw_json: r.raw_json,
    }));
    let ts_min = Infinity;
    let ts_max = -Infinity;
    for (const r of rows) {
        if (r.ts < ts_min)
            ts_min = r.ts;
        if (r.ts > ts_max)
            ts_max = r.ts;
    }
    if (!rows.length) {
        ts_min = 0;
        ts_max = 0;
    }
    const crawler_pubkey_hex = discoverCrawlerPubkeyHex(rows);
    return {
        version,
        source,
        rows: indexRows,
        meta: {
            version,
            source,
            count: rows.length,
            ts_min,
            ts_max,
            crawler_pubkey_hex,
        },
    };
}
export function snapshotFromJson(text) {
    return JSON.parse(text);
}
export function snapshotToJson(snap) {
    return JSON.stringify(snap);
}
