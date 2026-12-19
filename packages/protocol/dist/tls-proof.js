/** Inert reservation for a future zkTLS / TLSNotary tag. Shape-check only.
 * Never fetches, never verifies a presentation, never moves trust_tier or selection.
 * tls_proof_verified is a constant false. No branch may set it true. */
export const TLS_PROOF_MAX_BYTES = 512;
export const TLS_PROOF_SCHEMES = ["tlsn", "reclaim", "deco"];
const ABSENT = {
    present: false,
    well_formed: true,
    tls_proof_verified: false,
    trust_delta: 0,
    warning: null,
};
const SCHEME_RE = /^[a-z0-9-]{1,16}$/;
const REF_RE = /^sha256:[0-9a-f]{64}$/;
const LOCATOR_RE = /^https:\/\/[a-zA-Z0-9._~:/?#\[\]@!$&'()*+,;=%-]{1,420}$/;
const PRINTABLE_RE = /^[\x20-\x7E]+$/;
const KNOWN = new Set(TLS_PROOF_SCHEMES);
function blank(present, well_formed, warning) {
    return { present, well_formed, tls_proof_verified: false, trust_delta: 0, warning };
}
function printable(s) {
    return PRINTABLE_RE.test(s);
}
/** IP-literal or userinfo locator is malformed. Does not resolve DNS and does not fetch. */
function locatorOk(raw) {
    if (!LOCATOR_RE.test(raw) || !printable(raw))
        return false;
    let u;
    try {
        u = new URL(raw);
    }
    catch {
        return false;
    }
    if (u.protocol !== "https:")
        return false;
    if (u.username || u.password)
        return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    if (!host || host.includes(":") || host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host))
        return false;
    // userinfo can also hide in the raw string before the host (`https://user@host`).
    const rest = raw.slice("https://".length);
    const slash = rest.search(/[/?#]/);
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    if (authority.includes("@"))
        return false;
    return true;
}
/**
 * Pure tag check for kinds 31420 and 422. Other kinds are ignored (not an error).
 * A bad tag does not fail event verification. Callers must not fetch the locator.
 */
export function inspectTlsProof(tags, kind) {
    if (kind !== undefined && kind !== 31420 && kind !== 422)
        return ABSENT;
    const found = (tags ?? []).filter((t) => Array.isArray(t) && t[0] === "tls_proof");
    if (found.length === 0)
        return ABSENT;
    if (found.length >= 2)
        return blank(true, false, "tls_proof_duplicate");
    const tag = found[0];
    if (tag.length !== 3 && tag.length !== 4)
        return blank(true, false, "tls_proof_malformed");
    if (!tag.every((x) => typeof x === "string"))
        return blank(true, false, "tls_proof_malformed");
    const parts = tag;
    const encoded = JSON.stringify(parts);
    const sizeBad = encoded.length > TLS_PROOF_MAX_BYTES;
    const charsetBad = parts.some((x) => !printable(x));
    const scheme = parts[1] ?? "";
    const ref = parts[2] ?? "";
    const schemeShape = SCHEME_RE.test(scheme);
    const refOk = REF_RE.test(ref);
    const locOk = parts.length === 3 || locatorOk(parts[3] ?? "");
    const shapeOk = schemeShape && refOk && locOk && !charsetBad;
    if (sizeBad && shapeOk)
        return blank(true, false, "tls_proof_oversize");
    if (sizeBad || !shapeOk)
        return blank(true, false, "tls_proof_malformed");
    if (!KNOWN.has(scheme))
        return blank(true, true, "tls_proof_unknown_scheme");
    return blank(true, true, null);
}
