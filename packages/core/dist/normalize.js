import { sanitizeRawPolicies } from "./policy-shapes.js";
import { STATUS_CODE, STATUS_VALUES, payCodeToBit, arCodeToBit, catCodeToBit, } from "./codes.js";
export function computeEase(status, co, ag) {
    if (status !== "crawled")
        return null;
    if (co !== null && co !== undefined)
        return co;
    if (ag === 0)
        return 0;
    return null;
}
function payListToMask(list) {
    if (!Array.isArray(list))
        return 0;
    let m = 0;
    for (const item of list) {
        if (typeof item === "string")
            m |= payCodeToBit(item);
    }
    return m;
}
function buildSearch(d, name, cat, payCodes, arCodes) {
    const parts = [d, name ?? "", ...cat, ...payCodes, ...arCodes];
    return parts.join(" ").toLowerCase();
}
export function normalize(raw, source, ingestedAt) {
    const dRaw = raw.d;
    if (typeof dRaw !== "string" || !dRaw.trim()) {
        return { ok: false, reason: "missing or invalid d" };
    }
    const d = dRaw.trim().toLowerCase();
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) {
        return { ok: false, reason: "invalid domain format" };
    }
    const statusRaw = raw.status;
    if (typeof statusRaw !== "string" || !STATUS_VALUES.includes(statusRaw)) {
        return { ok: false, reason: "invalid status" };
    }
    const status = statusRaw;
    const ts = raw.ts;
    if (typeof ts !== "number" || !Number.isFinite(ts)) {
        return { ok: false, reason: "invalid ts" };
    }
    const v = raw.v;
    if (typeof v !== "string" || !v) {
        return { ok: false, reason: "invalid v" };
    }
    let cat_mask = 0;
    if (Array.isArray(raw.cat)) {
        for (const c of raw.cat) {
            if (typeof c === "string")
                cat_mask |= catCodeToBit(c);
        }
    }
    const ag = typeof raw.ag === "number" ? raw.ag : raw.ag === null ? null : null;
    const co = typeof raw.co === "number" ? raw.co : raw.co === null ? null : null;
    const steps = typeof raw.steps === "number" ? raw.steps : raw.steps === null ? null : null;
    let guest = null;
    if (raw.guest === true)
        guest = 1;
    else if (raw.guest === false)
        guest = 0;
    else if (raw.guest === null)
        guest = null;
    const kyc = typeof raw.kyc === "string" ? raw.kyc : raw.kyc === null ? null : null;
    const tos = typeof raw.tos === "string" ? raw.tos : raw.tos === null ? null : null;
    const tos_url = typeof raw.tos_url === "string" ? raw.tos_url : null;
    const tos_q = typeof raw.tos_q === "string" ? raw.tos_q : null;
    let btc = null;
    if (typeof raw.btc === "number")
        btc = raw.btc;
    else if (raw.btc === null)
        btc = null;
    let btc_any = null;
    if (raw.btc_any === true)
        btc_any = 1;
    else if (raw.btc_any === false)
        btc_any = 0;
    else if (raw.btc_any === null)
        btc_any = null;
    const btc_conf = typeof raw.btc_conf === "string" ? raw.btc_conf : null;
    const conf = typeof raw.conf === "string" ? raw.conf : null;
    const pay_any = payListToMask(raw.pay);
    const pay_online = payListToMask(raw.pay_online);
    const pay_instore = payListToMask(raw.pay_instore);
    const pay_unscoped = payListToMask(raw.pay_unscoped);
    const pay_no = payListToMask(raw.pay_no);
    let ar_mask = 0;
    const arCodes = [];
    if (Array.isArray(raw.ar)) {
        for (const entry of raw.ar) {
            if (entry && typeof entry === "object" && "c" in entry && typeof entry.c === "string") {
                const c = entry.c;
                arCodes.push(c);
                ar_mask |= arCodeToBit(c);
            }
        }
    }
    let anw_type = null;
    if (raw.anw && typeof raw.anw === "object" && "type" in raw.anw) {
        const t = raw.anw.type;
        if (typeof t === "string")
            anw_type = t;
    }
    const name = typeof raw.name === "string" ? raw.name : raw.name === null ? null : null;
    const name_ev = typeof raw.name_ev === "string" ? raw.name_ev : null;
    const payCodes = [];
    if (Array.isArray(raw.pay)) {
        for (const p of raw.pay)
            if (typeof p === "string")
                payCodes.push(p);
    }
    const ease = computeEase(status, co, ag);
    const search = buildSearch(d, name, Array.isArray(raw.cat) ? raw.cat.filter((x) => typeof x === "string") : [], payCodes, arCodes);
    const row = {
        d,
        name,
        name_ev,
        status,
        status_code: STATUS_CODE[status],
        ts,
        v,
        cat_mask,
        ag,
        co,
        steps,
        guest,
        kyc,
        tos,
        tos_url,
        tos_q,
        btc,
        btc_any,
        btc_conf,
        conf,
        pay_any,
        pay_online,
        pay_instore,
        pay_unscoped,
        pay_no,
        ar_mask,
        anw_type,
        ease,
        search,
        raw_json: JSON.stringify(sanitizeRawPolicies(raw)),
        source,
        event_id: typeof raw.event_id === "string" ? raw.event_id : null,
        pubkey: typeof raw.pubkey === "string" ? raw.pubkey : null,
        sig: typeof raw.sig === "string" ? raw.sig : null,
        ingested_at: ingestedAt,
    };
    return { ok: true, row };
}
export function isExampleDomain(d) {
    return d.endsWith(".example") || d.endsWith(".example.com") || d.includes(".example.");
}
export function rejectExampleUnlessAllowed(d, allowSynthetic) {
    if (d.endsWith(".example") || /\.example(\.|$)/.test(d)) {
        if (!allowSynthetic)
            return "synthetic *.example domains rejected (use --allow-synthetic in tests)";
    }
    return null;
}
