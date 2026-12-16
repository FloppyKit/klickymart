const str = (v, max = 2000) => typeof v === "string" && v.length > 0 && v.length <= max;
const url = (v) => (typeof v === "string" && /^https?:\/\/[^\s"<>]+$/i.test(v) && v.length <= 2048 ? v : undefined);
const obj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
/** null when not an array (not extracted); otherwise only the valid entries. */
export function cleanRestrictions(v) {
    if (!Array.isArray(v))
        return null;
    const out = [];
    for (const x of v.slice(0, 50)) {
        if (!obj(x) || !str(x.kind, 100) || !str(x.q))
            continue;
        const u = url(x.url);
        out.push({ kind: x.kind, q: x.q, ...(u ? { url: u } : {}) });
    }
    return out;
}
export function cleanConflicts(v) {
    if (!Array.isArray(v))
        return null;
    const out = [];
    for (const x of v.slice(0, 50)) {
        if (!obj(x) || typeof x.days !== "number" || !Number.isFinite(x.days) || x.days < 0 || x.days > 3650 || !str(x.q))
            continue;
        const u = url(x.url);
        out.push({ days: x.days, q: x.q, ...(u ? { url: u } : {}) });
    }
    return out;
}
/** Returns a copy of policies with both arrays cleaned (absent stays absent; non-arrays are removed). */
export function cleanPolicies(p) {
    if (!obj(p))
        return null;
    const out = { ...p };
    for (const [k, f] of [["return_restrictions", cleanRestrictions], ["conflicting_sources", cleanConflicts]]) {
        if (!(k in out))
            continue;
        const c = f(out[k]);
        if (c === null)
            delete out[k];
        else
            out[k] = c;
    }
    return out;
}
/** Ingest-side: a raw record with policies cleaned (policies that are not an object are dropped). */
export function sanitizeRawPolicies(raw) {
    if (!("policies" in raw))
        return raw;
    const c = cleanPolicies(raw.policies);
    const out = { ...raw };
    if (c)
        out.policies = c;
    else
        delete out.policies;
    return out;
}
