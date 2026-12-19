/** Ruling-only arbitration primitives. Pure: no I/O, no rank, no trust oracle.
 *  Handshake marks are recomputed here so this package never imports the worker. */
import { nostrEventId, verifyNostrEvent, } from "./verify.js";
import { NOSTR_KIND_ACCEPTANCE, NOSTR_KIND_ARBITER_PROFILE, NOSTR_KIND_ARBITER_RULING, NOSTR_KIND_DISPUTE, NOSTR_KIND_FULFILLMENT, NOSTR_KIND_NEED, } from "./kinds.js";
export const ARBITRATION_RAIL = "ruling-only";
export const ARBITRATION_MAX_EVENTS = 16;
export const ARBITRATION_THREAD_MAX_BYTES = 16 * 1024;
export const ARBITRATION_DISPUTE_EMBED_MAX_BYTES = 18 * 1024;
export const ARBITRATION_MAX_DISPUTES = 6;
export const ARBITRATION_MAX_RULINGS = 4;
/** created_at may lead the verifier clock by at most this many seconds. */
export const ARBITRATION_FUTURE_SKEW_S = 600;
/** Operator pubkeys that must never arbitrate or fulfill. Hardcoded so third-party
 *  callers cannot forget the worker list. Public keys only (not secrets):
 *  facilitator, default crawler, default site zap. In-repo custodial zapper list is empty. */
const FACILITATOR_PUBKEY = "138fdf32b9275166bf20083f97e1fa31a6c271dd0c15725a26258084c3b52dcb";
const DEFAULT_CRAWLER_PUBKEY_HEX = "3ac44bd91d4a0544403a0dfe4edc468c0f4e1ec8a26f2b2f58e979abe34d3242";
const SITE_ZAP_PUBKEY_HEX_DEFAULT = "8a9cdf5624acbed82094d5954137d7febc8f1c41f9cad1ce665bdf40236fd8e4";
export const KLICKYMART_OPERATOR_PUBKEYS = [
    FACILITATOR_PUBKEY,
    DEFAULT_CRAWLER_PUBKEY_HEX,
    SITE_ZAP_PUBKEY_HEX_DEFAULT,
];
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SPLIT_PCT_RE = /^[1-9][0-9]?$/;
const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F]/;
const SECRET_KEY_RE = /"(?:nsec|privkey|seckey)"/i;
const PROOF_TYPES = new Set(["url", "sha256", "tracking", "event", "order"]);
const REASONS = new Set(["non_delivery", "not_as_described", "non_payment", "other"]);
const VERDICTS = new Set(["requester", "fulfiller", "split", "dismissed"]);
const PROFILE_KEYS = new Set(["name", "summary", "rails", "fee_policy", "sla_hours", "rail_keys", "self_resolve_hours"]);
const EMBED_PAYLOAD_TAGS = new Set(["thread", "dispute_embed"]);
const BLOCKING_MARKS = new Set(["orphan", "requester_mismatch", "not_directed", "self_fulfillment", "late_fulfilment"]);
const MAX_MSAT = 21000000n * 100000000n * 1000n;
function fail(code, message) {
    return { ok: false, code, message };
}
function chars(s) {
    return [...s].length;
}
function hasBidi(s) {
    return BIDI_RE.test(s);
}
function hasSecretText(s) {
    return /nsec1/i.test(s) || /ncryptsec/i.test(s) || SECRET_KEY_RE.test(s);
}
function hasSecretValue(value) {
    if (!value || typeof value !== "object")
        return false;
    if (Array.isArray(value))
        return value.some(hasSecretValue);
    for (const [k, v] of Object.entries(value)) {
        if (k === "nsec" || k === "privkey" || k === "seckey")
            return true;
        if (hasSecretValue(v))
            return true;
    }
    return false;
}
function tagsDirty(tags, content) {
    if (hasBidi(content) || hasSecretText(content))
        return hasBidi(content) ? "bidi" : "secret";
    for (const tag of tags) {
        const skipPayload = EMBED_PAYLOAD_TAGS.has(tag[0] ?? "");
        for (let i = 0; i < tag.length; i++) {
            if (skipPayload && i >= 1)
                continue;
            const part = tag[i] ?? "";
            if (hasBidi(part))
                return "bidi";
            if (hasSecretText(part))
                return "secret";
        }
    }
    return null;
}
function hasExpiration(tags) {
    return tags.some((t) => t[0] === "expiration");
}
function hasMarkup(s) {
    return /[<>]/.test(s) || /:\/\//.test(s);
}
function forbiddenGraphTag(tags) {
    return tags.some((t) => t[0] === "r" || (t[0] === "a" && (t[1] ?? "").startsWith("31420:")));
}
function hasLabel(tags, label) {
    const L = tags.filter((t) => t[0] === "L");
    const l = tags.filter((t) => t[0] === "l");
    return L.length === 1 && L[0][1] === "klickymart" && l.length === 1 && l[0][1] === label && l[0][2] === "klickymart";
}
function eByMarker(tags, marker) {
    return tags.filter((t) => t[0] === "e" && t[3] === marker);
}
function oneHex(rows) {
    if (rows.length !== 1)
        return null;
    const id = rows[0]?.[1];
    return id && HEX64.test(id) ? id : null;
}
function excludedSet(keys) {
    const out = new Set();
    for (const key of [...(keys ?? []), ...KLICKYMART_OPERATOR_PUBKEYS]) {
        if (typeof key !== "string")
            continue;
        const norm = key.trim().toLowerCase();
        if (HEX64.test(norm))
            out.add(norm);
    }
    return out;
}
/** Each event id is signature-checked at most once per verifyArbitrationThread call. */
function memoizeVerify(verify) {
    const cache = new Map();
    return (ev) => {
        const hit = cache.get(ev.id);
        if (hit !== undefined)
            return hit;
        const ok = verify(ev);
        cache.set(ev.id, ok);
        return ok;
    };
}
function byId(rows) {
    return [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function authenticateEvent(ev, verifySignature) {
    if (!ev || typeof ev !== "object" || Array.isArray(ev))
        return null;
    const e = ev;
    if (typeof e.id !== "string" || !HEX64.test(e.id))
        return null;
    if (typeof e.pubkey !== "string" || !HEX64.test(e.pubkey))
        return null;
    if (typeof e.sig !== "string" || !HEX128.test(e.sig))
        return null;
    if (typeof e.created_at !== "number" || !Number.isInteger(e.created_at) || e.created_at <= 0)
        return null;
    if (typeof e.kind !== "number" || !Number.isInteger(e.kind) || e.kind < 0)
        return null;
    if (!Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string")))
        return null;
    if (typeof e.content !== "string")
        return null;
    const full = e;
    if (nostrEventId(full) !== full.id)
        return null;
    if (verifySignature)
        return verifySignature(full) ? full : null;
    return verifyNostrEvent(full).ok ? full : null;
}
/** Classify the optional arbiter tag. Extra tags never affect handshake validity. */
export function classifyArbiterTags(tags) {
    const rows = tags.filter((t) => t[0] === "arbiter");
    if (rows.length === 0)
        return { status: "none" };
    if (rows.length > 1)
        return { status: "multiple_arbiter_tags" };
    const t = rows[0] ?? [];
    if (t.length !== 5)
        return { status: "malformed_arbiter_tag" };
    const pubkey = t[1] ?? "";
    const rail = t[2] ?? "";
    const slug = t[3] ?? "";
    const pinned = t[4] ?? "";
    if (!HEX64.test(pubkey) || rail !== ARBITRATION_RAIL || !SLUG_RE.test(slug) || !HEX64.test(pinned)) {
        return { status: "malformed_arbiter_tag" };
    }
    return { status: "ok", pubkey, rail: ARBITRATION_RAIL, slug, pinned_id: pinned };
}
function decodeBase64Url(s, maxBytes) {
    const maxChars = Math.ceil(maxBytes / 3) * 4 + 8;
    if (s.length === 0 || s.length > maxChars || !/^[A-Za-z0-9_-]+={0,2}$/.test(s))
        return null;
    const body = s.replace(/=+$/g, "");
    const pad = body.length % 4 === 0 ? "" : "=".repeat(4 - (body.length % 4));
    try {
        const bin = atob(body.replace(/-/g, "+").replace(/_/g, "/") + pad);
        if (bin.length > maxBytes)
            return null;
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++)
            out[i] = bin.charCodeAt(i) & 0xff;
        return out;
    }
    catch {
        return null;
    }
}
function decodeThread(raw, needId, fulfillmentId, verifySignature) {
    const bytes = decodeBase64Url(raw, ARBITRATION_THREAD_MAX_BYTES);
    if (!bytes)
        return null;
    const text = new TextDecoder().decode(bytes);
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return null;
    }
    if (!Array.isArray(parsed) || parsed.length !== 2)
        return null;
    const need = authenticateEvent(parsed[0], verifySignature);
    const fulfillment = authenticateEvent(parsed[1], verifySignature);
    if (!need || !fulfillment)
        return null;
    if (need.kind !== NOSTR_KIND_NEED || fulfillment.kind !== NOSTR_KIND_FULFILLMENT)
        return null;
    if (need.id !== needId || fulfillment.id !== fulfillmentId)
        return null;
    return { need, fulfillment };
}
export function parseArbiterProfileEvent(ev, opts = {}) {
    const e = authenticateEvent(ev, opts.verifySignature);
    if (!e || e.kind !== NOSTR_KIND_ARBITER_PROFILE)
        return fail("bad_sig", "arbiter profile must be a signed kind 30424");
    const dirty = tagsDirty(e.tags, e.content);
    if (dirty)
        return fail(dirty, "profile contains secret material or bidi/zero-width characters");
    if (!hasLabel(e.tags, "arbiter-profile"))
        return fail("bad_label", "profile requires L=klickymart and l=arbiter-profile");
    const d = e.tags.filter((t) => t[0] === "d");
    if (d.length !== 1 || !SLUG_RE.test(d[0]?.[1] ?? ""))
        return fail("bad_d", "profile d tag must be one slug");
    if (excludedSet(opts.excludedOperatorPubkeys).has(e.pubkey))
        return fail("operator_key", "operator keys cannot publish arbiter profiles");
    let body;
    try {
        body = JSON.parse(e.content);
    }
    catch {
        return fail("bad_content", "profile content must be JSON");
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
        return fail("bad_content", "profile content must be a JSON object");
    const rec = body;
    if (hasSecretValue(rec))
        return fail("secret", "profile JSON contains a secret key");
    for (const key of Object.keys(rec)) {
        if (!PROFILE_KEYS.has(key))
            return fail("unknown_key", `unknown profile field ${key}`);
    }
    const name = rec.name;
    const summary = rec.summary;
    const rails = rec.rails;
    const fee = rec.fee_policy;
    const sla = rec.sla_hours;
    if (typeof name !== "string" || chars(name) < 1 || chars(name) > 80 || hasMarkup(name) || hasBidi(name)) {
        return fail(typeof name === "string" && hasBidi(name) ? "bidi" : "bad_fields", "profile name must be 1..80 chars without <> , URLs, or bidi/zero-width");
    }
    if (typeof summary !== "string" || chars(summary) < 1 || chars(summary) > 280 || hasMarkup(summary) || hasBidi(summary)) {
        return fail(typeof summary === "string" && hasBidi(summary) ? "bidi" : "bad_fields", "profile summary must be 1..280 chars without <> , URLs, or bidi/zero-width");
    }
    if (!Array.isArray(rails) || rails.length === 0 || rails.some((r) => typeof r !== "string" || chars(r) < 1 || hasBidi(r))) {
        return fail("bad_fields", "profile rails must be a non-empty array of strings");
    }
    const railList = rails;
    if (!railList.includes(ARBITRATION_RAIL)) {
        return fail("bad_fields", "profile rails must include ruling-only");
    }
    if (typeof fee !== "string" || chars(fee) < 1 || chars(fee) > 160 || hasMarkup(fee) || hasBidi(fee)) {
        return fail(typeof fee === "string" && hasBidi(fee) ? "bidi" : "bad_fields", "fee_policy must be 1..160 chars without <> , URLs, or bidi/zero-width");
    }
    if (typeof sla !== "number" || !Number.isInteger(sla) || sla < 1 || sla > 168)
        return fail("bad_fields", "sla_hours must be an integer 1..168");
    if ("rail_keys" in rec) {
        const railKeys = rec.rail_keys;
        if (!railKeys || typeof railKeys !== "object" || Array.isArray(railKeys))
            return fail("bad_fields", "rail_keys must be an object of strings");
        for (const [k, v] of Object.entries(railKeys)) {
            if (hasBidi(k) || (typeof v === "string" && hasBidi(v)))
                return fail("bidi", "rail_keys contains bidi/zero-width characters");
            if (typeof v !== "string")
                return fail("bad_fields", "rail_keys values must be strings");
        }
    }
    if ("self_resolve_hours" in rec) {
        const hours = rec.self_resolve_hours;
        if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168) {
            return fail("bad_fields", "self_resolve_hours must be an integer 1..168");
        }
    }
    return {
        ok: true,
        value: { id: e.id, pubkey: e.pubkey, created_at: e.created_at, slug: d[0][1], name, summary, rails: railList, fee_policy: fee, sla_hours: sla },
    };
}
export function parseDisputeEvent(ev, opts = {}) {
    const e = authenticateEvent(ev, opts.verifySignature);
    if (!e || e.kind !== NOSTR_KIND_DISPUTE)
        return fail("bad_sig", "dispute must be a signed kind 1424");
    const dirty = tagsDirty(e.tags, e.content);
    if (dirty)
        return fail(dirty, "dispute contains secret material or bidi/zero-width characters");
    if (forbiddenGraphTag(e.tags))
        return fail("forbidden_tag", "disputes cannot carry r or a 31420 tags");
    if (hasExpiration(e.tags))
        return fail("forbidden_tag", "disputes cannot carry a NIP-40 expiration tag");
    if (!hasLabel(e.tags, "dispute"))
        return fail("bad_label", "dispute requires L=klickymart and l=dispute");
    if (chars(e.content) > 140 || /[<>@]/.test(e.content) || /https?:\/\//i.test(e.content)) {
        return fail("bad_content", "dispute content must be empty or <= 140 chars without <> @ or URLs");
    }
    const needId = oneHex(eByMarker(e.tags, "need"));
    const fulfillmentId = oneHex(eByMarker(e.tags, "fulfillment"));
    const arbiter = oneHex(e.tags.filter((t) => t[0] === "p" && t[3] === "arbiter"));
    if (!needId || !fulfillmentId || !arbiter)
        return fail("bad_tags", "dispute needs need, fulfillment, and arbiter markers");
    if (e.tags.filter((t) => t[0] === "p").length !== 1)
        return fail("bad_tags", "dispute must have exactly one p tag");
    const stages = e.tags.filter((t) => t[0] === "stage");
    const stage = stages[0]?.[1];
    if (stages.length !== 1 || (stage !== "escalated" && stage !== "withdrawn"))
        return fail("bad_stage", "stage must be escalated or withdrawn");
    const reasons = e.tags.filter((t) => t[0] === "reason");
    const reason = reasons[0]?.[1];
    if (reasons.length !== 1 || !REASONS.has(reason ?? ""))
        return fail("bad_reason", "reason is not a v1 enum");
    const hashes = e.tags.filter((t) => t[0] === "evidence_hash");
    if (hashes.length > 1 || hashes.some((t) => t.length !== 2 || !HEX64.test(t[1] ?? "")))
        return fail("bad_evidence", "at most one lowercase evidence hash");
    const disputeRefs = eByMarker(e.tags, "dispute");
    if (stage === "withdrawn") {
        if (disputeRefs.length !== 1 || !HEX64.test(disputeRefs[0]?.[1] ?? ""))
            return fail("bad_tags", "withdrawal must reference the escalated dispute");
    }
    else if (disputeRefs.length !== 0) {
        return fail("bad_tags", "escalated disputes must not reference another dispute");
    }
    const extraE = e.tags.filter((t) => t[0] === "e" && t[3] !== "need" && t[3] !== "fulfillment" && t[3] !== "dispute");
    if (extraE.length)
        return fail("bad_tags", "unexpected e marker on dispute");
    const threads = e.tags.filter((t) => t[0] === "thread");
    if (threads.length > 1 || threads.some((t) => t.length !== 2))
        return fail("bad_thread", "at most one thread tag");
    let embedded = null;
    if (threads.length === 1) {
        embedded = decodeThread(threads[0][1] ?? "", needId, fulfillmentId, opts.verifySignature);
        if (!embedded)
            return fail("bad_thread", "thread tag must be base64url of two signed events within 16 KiB");
    }
    return {
        ok: true,
        value: {
            id: e.id,
            pubkey: e.pubkey,
            created_at: e.created_at,
            need_id: needId,
            fulfillment_id: fulfillmentId,
            arbiter_pubkey: arbiter,
            stage,
            references_dispute: stage === "withdrawn" ? disputeRefs[0][1] : null,
            reason: reason,
            evidence_hash: hashes[0]?.[1] ?? null,
            content: e.content,
            embedded,
        },
    };
}
export function parseArbiterRulingEvent(ev, opts = {}) {
    const e = authenticateEvent(ev, opts.verifySignature);
    if (!e || e.kind !== NOSTR_KIND_ARBITER_RULING)
        return fail("bad_sig", "ruling must be a signed kind 1425");
    const dirty = tagsDirty(e.tags, e.content);
    if (dirty)
        return fail(dirty, "ruling contains secret material or bidi/zero-width characters");
    if (forbiddenGraphTag(e.tags) || e.tags.some((t) => t[0] === "settlement_ref"))
        return fail("forbidden_tag", "rulings cannot carry r, a 31420, or settlement_ref tags");
    if (hasExpiration(e.tags))
        return fail("forbidden_tag", "rulings cannot carry a NIP-40 expiration tag");
    if (!hasLabel(e.tags, "arbiter-ruling"))
        return fail("bad_label", "ruling requires L=klickymart and l=arbiter-ruling");
    if (chars(e.content) < 1 || chars(e.content) > 1000 || /[<>]/.test(e.content)) {
        return fail("bad_content", "rationale must be 1..1000 chars without <>");
    }
    const needId = oneHex(eByMarker(e.tags, "need"));
    const fulfillmentId = oneHex(eByMarker(e.tags, "fulfillment"));
    const disputeId = oneHex(eByMarker(e.tags, "dispute"));
    const requester = oneHex(e.tags.filter((t) => t[0] === "p" && t[3] === "requester"));
    const fulfiller = oneHex(e.tags.filter((t) => t[0] === "p" && t[3] === "fulfiller"));
    if (!needId || !fulfillmentId || !disputeId || !requester || !fulfiller)
        return fail("bad_tags", "ruling markers are incomplete");
    const pTags = e.tags.filter((t) => t[0] === "p");
    if (pTags.length !== 2)
        return fail("bad_tags", "ruling must have exactly requester and fulfiller p tags");
    const rails = e.tags.filter((t) => t[0] === "rail");
    if (rails.length !== 1 || rails[0]?.[1] !== ARBITRATION_RAIL)
        return fail("bad_rail", "rail must be ruling-only");
    const verdicts = e.tags.filter((t) => t[0] === "verdict");
    const verdict = verdicts[0]?.[1];
    if (verdicts.length !== 1 || !VERDICTS.has(verdict ?? ""))
        return fail("bad_verdict", "verdict must be requester, fulfiller, split, or dismissed");
    const splits = e.tags.filter((t) => t[0] === "split_pct_requester");
    if (verdict === "split") {
        if (splits.length !== 1 || !SPLIT_PCT_RE.test(splits[0]?.[1] ?? ""))
            return fail("bad_split", "split requires split_pct_requester 1..99");
    }
    else if (splits.length !== 0) {
        return fail("bad_split", "split_pct_requester is forbidden unless verdict is split");
    }
    const hashes = e.tags.filter((t) => t[0] === "evidence_hash");
    if (hashes.length > 4 || hashes.some((t) => t.length !== 2 || !HEX64.test(t[1] ?? "")))
        return fail("bad_evidence", "ruling allows 0..4 lowercase evidence hashes");
    const embeds = e.tags.filter((t) => t[0] === "dispute_embed");
    if (embeds.length > 1 || embeds.some((t) => t.length !== 2))
        return fail("bad_dispute_embed", "at most one dispute_embed tag");
    let embedded_dispute = null;
    if (embeds.length === 1) {
        embedded_dispute = decodeDisputeEmbed(embeds[0][1] ?? "", disputeId, opts.verifySignature);
        if (!embedded_dispute)
            return fail("bad_dispute_embed", "dispute_embed must be base64url of the signed kind 1424 within 18 KiB");
    }
    return {
        ok: true,
        value: {
            id: e.id,
            pubkey: e.pubkey,
            created_at: e.created_at,
            need_id: needId,
            fulfillment_id: fulfillmentId,
            dispute_id: disputeId,
            requester,
            fulfiller,
            rail: ARBITRATION_RAIL,
            verdict: verdict,
            split_pct_requester: verdict === "split" ? splits[0][1] : null,
            evidence_hashes: hashes.map((t) => t[1]),
            rationale: e.content,
            embedded_dispute,
        },
    };
}
function decodeDisputeEmbed(raw, disputeId, verifySignature) {
    const bytes = decodeBase64Url(raw, ARBITRATION_DISPUTE_EMBED_MAX_BYTES);
    if (!bytes)
        return null;
    let parsed;
    try {
        parsed = JSON.parse(new TextDecoder().decode(bytes));
    }
    catch {
        return null;
    }
    const result = parseDisputeEvent(parsed, { verifySignature });
    if (!result.ok || result.value.id !== disputeId)
        return null;
    return result.value;
}
function parseMsat(v) {
    if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(v))
        return null;
    const n = BigInt(v);
    return n <= MAX_MSAT ? n : null;
}
function validateNeed(ev) {
    if (ev.kind !== NOSTR_KIND_NEED)
        return null;
    const amounts = ev.tags.filter((t) => t[0] === "amount");
    if (amounts.length > 1)
        return null;
    let offerMsat = null;
    let offerUnit = null;
    if (amounts[0]) {
        offerMsat = parseMsat(amounts[0][1]);
        offerUnit = amounts[0][2] ?? "msat";
        if (offerMsat === null)
            return null;
    }
    const directedTo = ev.tags.filter((t) => t[0] === "p").map((t) => t[1] ?? "");
    if (directedTo.some((p) => !HEX64.test(p)))
        return null;
    const ex = ev.tags.filter((t) => t[0] === "expiration");
    if (ex.length > 1)
        return null;
    let expiration = null;
    if (ex[0]) {
        if (!/^[0-9]+$/.test(ex[0][1] ?? ""))
            return null;
        expiration = Number(ex[0][1]);
        if (!Number.isInteger(expiration))
            return null;
    }
    if (eByMarker(ev.tags, "need").length || eByMarker(ev.tags, "fulfillment").length)
        return null;
    return { id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, offerMsat, offerUnit, directedTo, expiration, tags: ev.tags };
}
function validateFulfillment(ev) {
    if (ev.kind !== NOSTR_KIND_FULFILLMENT)
        return null;
    const needs = eByMarker(ev.tags, "need");
    if (needs.length !== 1 || !HEX64.test(needs[0]?.[1] ?? ""))
        return null;
    const ps = ev.tags.filter((t) => t[0] === "p");
    if (ps.length !== 1 || !HEX64.test(ps[0]?.[1] ?? ""))
        return null;
    if (eByMarker(ev.tags, "fulfillment").length)
        return null;
    const amounts = ev.tags.filter((t) => t[0] === "amount");
    if (amounts.length > 1)
        return null;
    let owedMsat = null;
    if (amounts[0]) {
        owedMsat = parseMsat(amounts[0][1]);
        if (owedMsat === null)
            return null;
    }
    let proofs = 0;
    for (const t of ev.tags.filter((x) => x[0] === "proof")) {
        if (!PROOF_TYPES.has(t[1] ?? "") || !t[2])
            return null;
        if ((t[1] === "sha256" || t[1] === "event") && !HEX64.test(t[2]))
            return null;
        proofs++;
    }
    const bolt = ev.tags.filter((t) => t[0] === "bolt11");
    if (bolt.length > 1)
        return null;
    if (bolt[0] && !/^ln(bc|tb|bcrt)/i.test(bolt[0][1] ?? ""))
        return null;
    return {
        id: ev.id,
        pubkey: ev.pubkey,
        created_at: ev.created_at,
        needId: needs[0][1],
        requester: ps[0][1],
        owedMsat,
        noProof: proofs === 0 && !ev.content.trim(),
        tags: ev.tags,
    };
}
function validateAcceptance(ev) {
    if (ev.kind !== NOSTR_KIND_ACCEPTANCE)
        return null;
    const needs = eByMarker(ev.tags, "need");
    const fuls = eByMarker(ev.tags, "fulfillment");
    const review = needs.length === 0;
    if (needs.length > 1 || fuls.length > 1)
        return null;
    if (needs.length === 1 && fuls.length !== 1)
        return null;
    for (const t of [...needs, ...fuls])
        if (!HEX64.test(t[1] ?? ""))
            return null;
    const ps = ev.tags.filter((t) => t[0] === "p");
    if (!review && (ps.length !== 1 || !HEX64.test(ps[0]?.[1] ?? "")))
        return null;
    if (review && !ev.tags.some((t) => t[0] === "a" && (t[1] ?? "").startsWith("31420:")) && !ev.tags.some((t) => t[0] === "r"))
        return null;
    const amount = ev.tags.filter((t) => t[0] === "amount");
    const tip = ev.tags.filter((t) => t[0] === "tip");
    if (amount.length > 1 || tip.length > 1)
        return null;
    const amountMsat = amount[0] ? parseMsat(amount[0][1]) : null;
    const tipMsat = tip[0] ? parseMsat(tip[0][1]) : null;
    if (amount[0] && amountMsat === null)
        return null;
    if (tip[0] && tipMsat === null)
        return null;
    if (tipMsat !== null && amountMsat === null)
        return null;
    if (tipMsat !== null && amountMsat !== null && tipMsat > amountMsat)
        return null;
    const st = ev.tags.find((t) => t[0] === "status")?.[1] ?? "accepted";
    if (st !== "accepted" && st !== "rejected")
        return null;
    const pre = ev.tags.find((t) => t[0] === "preimage")?.[1];
    const zap = ev.tags.find((t) => t[0] === "zap")?.[1];
    if (pre !== undefined && !HEX64.test(pre))
        return null;
    if (zap !== undefined && !HEX64.test(zap))
        return null;
    return { pubkey: ev.pubkey, needId: needs[0]?.[1] ?? null, fulfillmentId: fuls[0]?.[1] ?? null, fulfiller: ps[0]?.[1] ?? null, review, status: st };
}
function fulfillmentMarks(ful, need) {
    if (!need)
        return ["orphan"];
    const marks = [];
    if (need.pubkey === ful.pubkey)
        marks.push("self_fulfillment");
    if (ful.requester !== need.pubkey)
        marks.push("requester_mismatch");
    if (need.directedTo.length && !need.directedTo.includes(ful.pubkey))
        marks.push("not_directed");
    if (ful.owedMsat !== null) {
        if (need.offerMsat === null)
            marks.push("owed_without_offer");
        else if (need.offerUnit !== "msat")
            marks.push("unit_not_comparable");
        else if (ful.owedMsat > need.offerMsat)
            marks.push("owed_exceeds_offer");
    }
    if (ful.noProof)
        marks.push("no_proof");
    if (need.expiration !== null && ful.created_at > need.expiration)
        marks.push("late_fulfilment");
    return marks;
}
function blank(partial = {}) {
    return {
        need_id: null,
        fulfillment_id: null,
        arbiter_pubkey: null,
        rail: null,
        arbiter_slug: null,
        pinned_profile_id: null,
        profile_changed: false,
        bound: false,
        error: null,
        handshake_marks: [],
        status: "none",
        canonical_ruling: null,
        rulings: [],
        disputes: [],
        withdrawn_by_filer: false,
        embedded_thread_used: false,
        embedded_dispute_used: false,
        truncated: false,
        ...partial,
    };
}
function tagError(a, b) {
    if (a.status === "multiple_arbiter_tags" || b.status === "multiple_arbiter_tags")
        return "multiple_arbiter_tags";
    if (a.status === "malformed_arbiter_tag" || b.status === "malformed_arbiter_tag")
        return "malformed_arbiter_tag";
    if (a.status === "none" && b.status === "none")
        return null;
    if (a.status !== "ok" || b.status !== "ok")
        return "arbiter_mismatch";
    if (a.pubkey !== b.pubkey || a.rail !== b.rail || a.slug !== b.slug || a.pinned_id !== b.pinned_id)
        return "arbiter_mismatch";
    return null;
}
function toRuling(r) {
    return {
        id: r.id,
        pubkey: r.pubkey,
        created_at: r.created_at,
        verdict: r.verdict,
        split_pct_requester: r.split_pct_requester,
        rail: r.rail,
        dispute_id: r.dispute_id,
        evidence_hashes: r.evidence_hashes,
        rationale: r.rationale,
    };
}
function rulingTuple(r) {
    return `${r.verdict}\0${r.split_pct_requester ?? ""}\0${r.rail}`;
}
function evidenceKey(r) {
    return [...r.evidence_hashes].sort().join("\0");
}
function rationaleDiffers(rows) {
    const base = rows[0];
    const key = evidenceKey(base);
    return rows.some((r) => r.rationale !== base.rationale || evidenceKey(r) !== key);
}
function profileSlug(ev) {
    const d = ev.tags.filter((t) => t[0] === "d");
    if (d.length !== 1 || !SLUG_RE.test(d[0]?.[1] ?? ""))
        return null;
    return d[0][1];
}
/** NIP-01 newest (created_at, then lowest id) among every authenticated 30424, parsed or not. */
function profileChanged(refs, pubkey, slug, pinned) {
    const rows = refs.filter((p) => p.pubkey === pubkey && p.slug === slug);
    if (rows.length === 0)
        return false;
    const newest = [...rows].sort((a, b) => (b.created_at - a.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
    return newest.id !== pinned;
}
export function verifyArbitrationThread(input) {
    const events = input.events;
    if (!Array.isArray(events))
        return { ...blank({ error: "bad_input" }), bindings: [] };
    if (events.length > ARBITRATION_MAX_EVENTS)
        return { ...blank({ error: "too_many_events" }), bindings: [] };
    const targetNeed = input.targetNeedId;
    const targetFul = input.targetFulfillmentId;
    if (targetNeed !== undefined && !HEX64.test(targetNeed))
        return { ...blank({ error: "malformed_target" }), bindings: [] };
    if (targetFul !== undefined && !HEX64.test(targetFul))
        return { ...blank({ error: "malformed_target" }), bindings: [] };
    const excluded = excludedSet(input.excludedOperatorPubkeys);
    const nowS = typeof input.nowS === "number" && Number.isFinite(input.nowS) ? input.nowS : Math.floor(Date.now() / 1000);
    const hook = memoizeVerify(input.verifySignature ?? ((ev) => verifyNostrEvent(ev).ok));
    const authed = [];
    const seen = new Set();
    for (const raw of events) {
        const ev = authenticateEvent(raw, hook);
        if (!ev || seen.has(ev.id))
            continue;
        seen.add(ev.id);
        authed.push(ev);
    }
    const topNeeds = new Map();
    const topFuls = new Map();
    const acceptances = [];
    const profileRefs = [];
    const disputes = [];
    const rulings = [];
    for (const ev of authed) {
        if (ev.kind === NOSTR_KIND_NEED && !topNeeds.has(ev.id))
            topNeeds.set(ev.id, ev);
        else if (ev.kind === NOSTR_KIND_FULFILLMENT && !topFuls.has(ev.id))
            topFuls.set(ev.id, ev);
        else if (ev.kind === NOSTR_KIND_ACCEPTANCE)
            acceptances.push(ev);
        else if (ev.kind === NOSTR_KIND_ARBITER_PROFILE) {
            const slug = profileSlug(ev);
            if (slug)
                profileRefs.push({ id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, slug });
        }
        else if (ev.kind === NOSTR_KIND_DISPUTE) {
            const parsed = parseDisputeEvent(ev, { verifySignature: hook });
            if (parsed.ok)
                disputes.push(parsed.value);
        }
        else if (ev.kind === NOSTR_KIND_ARBITER_RULING) {
            const parsed = parseArbiterRulingEvent(ev, { verifySignature: hook });
            if (parsed.ok)
                rulings.push(parsed.value);
        }
    }
    const recoveredDisputeIds = new Set();
    const disputeIds = new Set(disputes.map((d) => d.id));
    for (const ruling of rulings) {
        const embedded = ruling.embedded_dispute;
        if (!embedded || disputeIds.has(embedded.id))
            continue;
        disputes.push(embedded);
        disputeIds.add(embedded.id);
        recoveredDisputeIds.add(embedded.id);
    }
    const embeddedNeeds = new Map();
    const embeddedFuls = new Map();
    for (const d of disputes) {
        if (!d.embedded)
            continue;
        if (!embeddedNeeds.has(d.embedded.need.id))
            embeddedNeeds.set(d.embedded.need.id, d.embedded.need);
        if (!embeddedFuls.has(d.embedded.fulfillment.id))
            embeddedFuls.set(d.embedded.fulfillment.id, d.embedded.fulfillment);
    }
    const fulById = new Map(embeddedFuls);
    for (const [id, ev] of topFuls)
        fulById.set(id, ev);
    let candidates = [...fulById.values()];
    if (targetFul)
        candidates = candidates.filter((ev) => ev.id === targetFul);
    if (targetNeed) {
        candidates = candidates.filter((ev) => eByMarker(ev.tags, "need")[0]?.[1] === targetNeed);
    }
    if (targetFul && candidates.length === 0) {
        const missing = blank({ fulfillment_id: targetFul, need_id: targetNeed ?? null, error: "orphan", handshake_marks: ["orphan"] });
        return { ...missing, bindings: [missing] };
    }
    if (candidates.length === 0)
        return { ...blank(), bindings: [] };
    const bindings = candidates.map((fulEv) => bindOne(fulEv, {
        topNeeds, topFuls, embeddedNeeds, acceptances, profileRefs, disputes, rulings, excluded, nowS, recoveredDisputeIds,
    }));
    if (!targetFul && bindings.length > 1) {
        return { ...blank({ error: "multiple_fulfillments" }), bindings };
    }
    const only = bindings[0];
    return { ...only, bindings: [only] };
}
function bindOne(fulEv, ctx) {
    const futureDated = (createdAt) => createdAt > ctx.nowS + ARBITRATION_FUTURE_SKEW_S;
    const fulParsed = validateFulfillment(fulEv);
    const needId = fulParsed?.needId ?? eByMarker(fulEv.tags, "need")[0]?.[1] ?? null;
    const topNeed = needId ? ctx.topNeeds.get(needId) ?? null : null;
    const embeddedNeed = needId ? ctx.embeddedNeeds.get(needId) ?? null : null;
    const needEv = topNeed ?? embeddedNeed;
    const needParsed = needEv ? validateNeed(needEv) : null;
    const embeddedThreadUsed = !ctx.topFuls.has(fulEv.id) || (!!needId && !ctx.topNeeds.has(needId) && !!embeddedNeed);
    const pairPreview = ctx.disputes.filter((d) => d.need_id === (needParsed?.id ?? needId) && d.fulfillment_id === fulEv.id);
    const base = blank({
        need_id: needParsed?.id ?? (HEX64.test(needId ?? "") ? needId : null),
        fulfillment_id: fulEv.id,
        embedded_thread_used: embeddedThreadUsed,
        embedded_dispute_used: pairPreview.some((d) => ctx.recoveredDisputeIds.has(d.id)),
    });
    const threadFuture = futureDated(fulEv.created_at) || (!!needEv && futureDated(needEv.created_at));
    if (!fulParsed)
        return { ...base, error: threadFuture ? "future_dated" : "invalid", handshake_marks: ["invalid"], status: "none" };
    if (!needParsed)
        return { ...base, error: threadFuture ? "future_dated" : "orphan", handshake_marks: ["orphan"], status: "none" };
    const marks = fulfillmentMarks(fulParsed, needParsed);
    const blocking = marks.find((m) => BLOCKING_MARKS.has(m)) ?? null;
    const tagA = classifyArbiterTags(needParsed.tags);
    const tagB = classifyArbiterTags(fulParsed.tags);
    const agreed = tagA.status === "ok" && tagB.status === "ok" && tagError(tagA, tagB) === null ? tagA : null;
    const changed = agreed ? profileChanged(ctx.profileRefs, agreed.pubkey, agreed.slug, agreed.pinned_id) : false;
    const tagged = agreed
        ? {
            arbiter_pubkey: agreed.pubkey,
            rail: agreed.rail,
            arbiter_slug: agreed.slug,
            pinned_profile_id: agreed.pinned_id,
            profile_changed: changed,
        }
        : { profile_changed: false };
    const pairDisputes = ctx.disputes.filter((d) => d.need_id === needParsed.id && d.fulfillment_id === fulParsed.id);
    const { accepted, rejected } = acceptDisputes(pairDisputes, needParsed, fulParsed, ctx.nowS, agreed?.pubkey ?? null);
    const disputeViews = byId([
        ...accepted.map((d) => disputeView(d, null)),
        ...rejected,
    ]);
    const embeddedDisputeUsed = pairDisputes.some((d) => ctx.recoveredDisputeIds.has(d.id));
    if (threadFuture) {
        return {
            ...base,
            ...tagged,
            embedded_dispute_used: embeddedDisputeUsed,
            bound: false,
            error: "future_dated",
            handshake_marks: marks,
            status: "none",
            disputes: disputeViews,
            canonical_ruling: null,
            rulings: [],
        };
    }
    const consent = needParsed.directedTo.includes(fulParsed.pubkey)
        || ctx.acceptances.some((ev) => consents(ev, needParsed, fulParsed))
        || accepted.some((d) => d.stage === "escalated" && d.pubkey === needParsed.pubkey);
    let error = blocking;
    if (!error && (ctx.excluded.has(fulParsed.pubkey) || (agreed !== null && ctx.excluded.has(agreed.pubkey))))
        error = "operator_key";
    if (!error)
        error = tagError(tagA, tagB);
    if (!error && agreed && (agreed.pubkey === needParsed.pubkey || agreed.pubkey === fulParsed.pubkey))
        error = "self_arbitration";
    if (!error && !agreed && tagA.status === "none" && tagB.status === "none")
        error = null;
    const bound = error === null && !!agreed && consent;
    if (!bound && error === null && agreed && !consent)
        error = "no_requester_consent";
    if (!bound || !agreed) {
        return {
            ...base,
            ...tagged,
            embedded_dispute_used: embeddedDisputeUsed,
            error,
            handshake_marks: marks,
            status: "none",
            disputes: disputeViews,
            canonical_ruling: null,
            rulings: [],
        };
    }
    const escalated = new Map(accepted.filter((d) => d.stage === "escalated").map((d) => [d.id, d]));
    const validRulings = [];
    for (const r of ctx.rulings) {
        if (futureDated(r.created_at))
            continue;
        if (r.pubkey !== agreed.pubkey)
            continue;
        if (r.need_id !== needParsed.id || r.fulfillment_id !== fulParsed.id)
            continue;
        if (r.requester !== needParsed.pubkey || r.fulfiller !== fulParsed.pubkey || r.rail !== agreed.rail)
            continue;
        const dispute = escalated.get(r.dispute_id);
        if (!dispute || r.created_at < dispute.created_at)
            continue;
        validRulings.push(toRuling(r));
    }
    const sortedRulings = byId(validRulings);
    const withdrawnIds = new Set(accepted.filter((d) => d.stage === "withdrawn").map((d) => d.references_dispute));
    const withdrawnByFiler = sortedRulings.some((r) => withdrawnIds.has(r.dispute_id));
    const disagree = sortedRulings.length >= 2 && sortedRulings.some((r) => rulingTuple(r) !== rulingTuple(sortedRulings[0]));
    if (disagree) {
        return {
            ...base,
            ...tagged,
            embedded_dispute_used: embeddedDisputeUsed,
            bound: true,
            error: null,
            handshake_marks: marks,
            status: "arbiter_equivocated",
            canonical_ruling: null,
            rulings: sortedRulings,
            disputes: disputeViews,
            withdrawn_by_filer: withdrawnByFiler,
        };
    }
    if (accepted.length > ARBITRATION_MAX_DISPUTES) {
        return {
            ...base,
            ...tagged,
            embedded_dispute_used: embeddedDisputeUsed,
            bound: true,
            error: "too_many_disputes",
            handshake_marks: marks,
            status: "none",
            canonical_ruling: null,
            rulings: [],
            disputes: disputeViews,
            withdrawn_by_filer: false,
            truncated: true,
        };
    }
    if (sortedRulings.length > ARBITRATION_MAX_RULINGS) {
        return {
            ...base,
            ...tagged,
            embedded_dispute_used: embeddedDisputeUsed,
            bound: true,
            error: "too_many_rulings",
            handshake_marks: marks,
            status: "none",
            canonical_ruling: null,
            rulings: sortedRulings,
            disputes: disputeViews,
            withdrawn_by_filer: withdrawnByFiler,
            truncated: true,
        };
    }
    if (sortedRulings.length === 0) {
        return {
            ...base,
            ...tagged,
            embedded_dispute_used: embeddedDisputeUsed,
            bound: true,
            error: null,
            handshake_marks: marks,
            status: statusFrom(accepted, []),
            disputes: disputeViews,
            canonical_ruling: null,
            rulings: [],
            withdrawn_by_filer: false,
        };
    }
    const canonical = sortedRulings[0];
    return {
        ...base,
        ...tagged,
        embedded_dispute_used: embeddedDisputeUsed,
        bound: true,
        error: null,
        handshake_marks: marks,
        status: "ruled",
        canonical_ruling: canonical,
        rulings: sortedRulings,
        disputes: disputeViews,
        withdrawn_by_filer: withdrawnByFiler,
        ...(sortedRulings.length > 1 ? { rationale_differs: rationaleDiffers(sortedRulings) } : {}),
    };
}
function disputeView(d, error) {
    return {
        id: d.id,
        pubkey: d.pubkey,
        created_at: d.created_at,
        stage: d.stage,
        reason: d.reason,
        evidence_hash: d.evidence_hash,
        references_dispute: d.references_dispute,
        error,
    };
}
function acceptDisputes(rows, need, ful, nowS, arbiterPubkey) {
    const floor = Math.max(need.created_at, ful.created_at);
    const party = new Set([need.pubkey, ful.pubkey]);
    const accepted = [];
    const rejected = [];
    const future = (createdAt) => createdAt > nowS + ARBITRATION_FUTURE_SKEW_S;
    const structuralEscalations = rows.filter((d) => d.stage === "escalated" && d.created_at >= floor && !future(d.created_at) && party.has(d.pubkey) && (arbiterPubkey === null || d.arbiter_pubkey === arbiterPubkey));
    const escalationById = new Map(structuralEscalations.map((d) => [d.id, d]));
    for (const d of rows) {
        if (future(d.created_at)) {
            rejected.push(disputeView(d, "future_dated"));
            continue;
        }
        if (d.created_at < floor) {
            rejected.push(disputeView(d, "clock_skew"));
            continue;
        }
        if (arbiterPubkey !== null && d.arbiter_pubkey !== arbiterPubkey) {
            rejected.push(disputeView(d, "arbiter_mismatch"));
            continue;
        }
        if (!party.has(d.pubkey)) {
            rejected.push(disputeView(d, "unauthorized_filer"));
            continue;
        }
        if (d.stage === "escalated") {
            accepted.push(d);
            continue;
        }
        const ref = d.references_dispute ? escalationById.get(d.references_dispute) : undefined;
        if (!ref) {
            rejected.push(disputeView(d, "orphan_withdrawal"));
            continue;
        }
        if (ref.pubkey !== d.pubkey) {
            rejected.push(disputeView(d, "unauthorized_withdrawal"));
            continue;
        }
        accepted.push(d);
    }
    return { accepted, rejected };
}
function consents(ev, need, ful) {
    const acc = validateAcceptance(ev);
    if (!acc || acc.review || acc.status !== "accepted")
        return false;
    return acc.pubkey === need.pubkey && acc.needId === need.id && acc.fulfillmentId === ful.id && acc.fulfiller === ful.pubkey;
}
function statusFrom(accepted, rulings) {
    if (rulings.length)
        return "ruled";
    const withdrawn = new Set(accepted.filter((d) => d.stage === "withdrawn").map((d) => d.references_dispute));
    const active = accepted.some((d) => d.stage === "escalated" && !withdrawn.has(d.id));
    if (active)
        return "escalated";
    if (accepted.some((d) => d.stage === "withdrawn"))
        return "withdrawn";
    return "none";
}
