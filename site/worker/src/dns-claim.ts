import { takeAll } from "./ratelimit";
import { markFacilitatedHistory } from "./facilitate";
/** DNS TXT store claims (Path 3, trust_tier verified via "store claim: DNS TXT").
 * GO-KM-CLAIM-FLOAT: one proof line, key and float hash together:
 *   klickymart-claim=<npub>;float=sha256:<CLAIM_FLOAT_SHA256>
 * Owner: publish TXT at _klickymart.<domain> with that line, then POST a kind 1423
 * signed by that key with tags [["r", domain], ["claim", "dns"]]. Revoke with [["claim", "revoke"]] signed by the same key. */
import { verifyNostrEvent } from "./nostr-verify";
import { NOSTR_KIND_STORE_SUGGESTION } from "./nostr-kinds";
import { hexToNpub } from "./claim";
import { normalizeSubmitDomain, clearTierCache } from "./submissions";

export type TxtLookup = (name: string) => Promise<string[] | null>;
/** DNS-over-HTTPS TXT lookup (Cloudflare). null = lookup failed. */
export const dohTxt: TxtLookup = async (name) => {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, { headers: { Accept: "application/dns-json" } });
    if (!r.ok) return null;
    const j = await r.json() as { Status?: number; Answer?: { type: number; data: string }[] };
    if (j.Status !== 0 && j.Status !== 3) return null;
    return (j.Answer ?? []).filter((a) => a.type === 16).map((a) => (a.data.match(/"((?:[^"\\]|\\.)*)"/g) ?? [a.data]).map((x) => x.replace(/^"|"$/g, "")).join(""));
  } catch { return null; }
};
/** GO-KM-CLAIM-FLOAT: SHA-256 of FloppyKit/btc-float-public methodology/EQUATIONS.md (locked 2026-11-13). */
export const CLAIM_FLOAT_SHA256 = "0d696d010b1ef15bd10b1bfa2e49318b1e9e0935e1efac05e69b91c2bdb4b18f";
/** The float half of the proof line, e.g. float=sha256:0d69...b18f. */
export const CLAIM_FLOAT_TOKEN = `float=sha256:${CLAIM_FLOAT_SHA256}`;
/** The canonical one-line proof, used for DNS TXT, /.well-known/klickymart.txt and the meta content. */
export const claimLine = (key: string) => `klickymart-claim=${key};${CLAIM_FLOAT_TOKEN}`;
const CLAIM_PREFIX_RE = /^klickymart-claim=/i;
const FLOAT_RE = /^float=sha256:([0-9a-f]{64})$/i;
/** KM-004 + GO-KM-CLAIM-FLOAT: one TXT string must carry both the FULL key (the bech32 npub or the 64-hex
 * pubkey, bare or as klickymart-claim=<value>) and the token float=sha256:<CLAIM_FLOAT_SHA256> (hex compared
 * case-insensitively). Key only, float only, or a wrong hash is no proof. Whitespace / ";" / "," still split tokens. */
export function txtNames(npub: string, txts: string[], hex?: string): boolean {
  const ok = new Set([npub, ...(hex ? [hex.toLowerCase()] : [])].filter((x) => x.length >= 63));
  const hasKey = (w: string) => { const v = w.replace(CLAIM_PREFIX_RE, ""); return ok.has(v) || ok.has(v.toLowerCase()); };
  const hasFloat = (w: string) => { const m = w.match(FLOAT_RE); return !!m && m[1]!.toLowerCase() === CLAIM_FLOAT_SHA256; };
  return txts.some((t) => {
    const ws = t.trim().replace(/^"|"$/g, "").split(/[\s;,]+/).filter((w) => w.length > 0);
    return ws.some(hasKey) && ws.some(hasFloat);
  });
}

type Res = { status: number; body: Record<string, unknown> };
export async function handleDnsClaim(db: D1Database | undefined, body: Record<string, unknown>, opts: { lookup?: TxtLookup; dryRun?: boolean; now?: number } = {}): Promise<Res> {
  const lookup = opts.lookup ?? dohTxt; const now = opts.now ?? Date.now(); const nowS = Math.floor(now / 1000);
  const bad = (code: string, message: string, status = 400): Res => ({ status, body: { ok: false, error: { code, message } } });
  if (!db) return bad("storage_error", "claims storage not ready", 503);
  // Re-check without an event: re-verify active claims for a domain; TXT gone -> dns-removed.
  if (!body.event) {
    const n = normalizeSubmitDomain(body.domain);
    if (!n.ok) return bad(n.code, n.message);
    const rows = (await db.prepare("SELECT pubkey FROM store_claims WHERE domain = ? AND status = 'active'").bind(n.domain).all<{ pubkey: string }>()).results ?? [];
    if (!rows.length) return { status: 200, body: { ok: true, domain: n.domain, rechecked: [], dry_run: !!opts.dryRun } }; // KIMI-010: no lookup when nothing to re-check
    if (await recheckThrottled(db, n.domain, nowS)) return bad("rate_limited", "re-check limit: once per domain per 10 minutes, 120 per hour overall", 429);
    const txts = await lookup(`_klickymart.${n.domain}`);
    if (txts === null) return bad("dns_error", "TXT lookup failed; nothing changed", 502);
    const out = [];
    for (const r of rows) {
      const still = txtNames(hexToNpub(r.pubkey), txts, r.pubkey);
      if (!opts.dryRun) await db.prepare(still ? "UPDATE store_claims SET checked_at = ? WHERE domain = ? AND pubkey = ?" : "UPDATE store_claims SET status = 'dns-removed', checked_at = ?, revoked_at = ? WHERE domain = ? AND pubkey = ?").bind(...(still ? [nowS, n.domain, r.pubkey] : [nowS, nowS, n.domain, r.pubkey])).run();
      out.push({ npub: hexToNpub(r.pubkey), status: still ? "active" : "dns-removed" });
    }
    if (!opts.dryRun) clearTierCache();
    return { status: 200, body: { ok: true, domain: n.domain, rechecked: out, dry_run: !!opts.dryRun } };
  }
  { // KIMI-010: admission limit before signature checks and DNS work for signed claims (per claimed domain + global)
    const tags = (body.event as { tags?: unknown })?.tags;
    const rd = Array.isArray(tags) ? String((tags.find((t) => Array.isArray(t) && t[0] === "r") as string[] | undefined)?.[1] ?? "") : "";
    if (await recheckThrottled(db, rd, nowS, 10, "dnsev")) return bad("rate_limited", "claim limit reached; try again later", 429);
  }
  const ev = body.event as { id: string; pubkey: string; kind: number; created_at: number; tags: string[][]; content: string; sig: string };
  if (JSON.stringify(ev).length > 4096) return bad("too_large", "event too large", 413);
  if (/nsec1/i.test(JSON.stringify(body))) return bad("secret_sent", "never send a secret key");
  const v = verifyNostrEvent(ev as never, NOSTR_KIND_STORE_SUGGESTION);
  if (!v.ok) return bad("bad_signature", `${v.reason} (expected a signed kind ${NOSTR_KIND_STORE_SUGGESTION})`);
  if (Math.abs(ev.created_at - nowS) > 86400) return bad("bad_time", "claim events must be created within the last 24 hours");
  const action = ev.tags.find((t) => t[0] === "claim")?.[1];
  if (action !== "dns" && action !== "revoke") return bad("bad_claim", 'needs a ["claim", "dns"] or ["claim", "revoke"] tag');
  const n = normalizeSubmitDomain(ev.tags.find((t) => t[0] === "r")?.[1]);
  if (!n.ok) return bad(n.code, n.message);
  if (n.input_host !== n.domain) return bad("bad_domain", "claim the registrable domain itself (no sub-domain)");
  const pk = ev.pubkey.toLowerCase(); const npub = hexToNpub(pk); const name = `_klickymart.${n.domain}`;
  if (action === "revoke") {
    const cur = await db.prepare("SELECT status FROM store_claims WHERE domain = ? AND pubkey = ?").bind(n.domain, pk).first<{ status: string }>();
    if (!cur) return bad("not_found", "no claim by this key for this domain", 404);
    if (!opts.dryRun) { await db.prepare("UPDATE store_claims SET status = 'revoked', revoked_at = ?, revoke_event_id = ?, checked_at = ? WHERE domain = ? AND pubkey = ?").bind(nowS, ev.id, nowS, n.domain, pk).run(); clearTierCache(); }
    return { status: 200, body: { ok: true, domain: n.domain, npub, status: "revoked", previous: cur.status, dry_run: !!opts.dryRun, stored: !opts.dryRun } };
  }
  const txts = await lookup(name);
  if (txts === null) return bad("dns_error", `TXT lookup for ${name} failed; try again`, 502);
  if (!txtNames(npub, txts, pk)) return { status: 422, body: { ok: false, domain: n.domain, npub, error: { code: "txt_missing", message: `no TXT record at ${name} carries one proof line with the key and the float hash: ${claimLine(npub)}` }, found: txts.slice(0, 5) } };
  if (!opts.dryRun) {
    await db.prepare(`INSERT INTO store_claims (domain,pubkey,method,status,txt,event_id,claimed_at,checked_at) VALUES (?,?,'dns','active',?,?,?,?)
      ON CONFLICT(domain,pubkey) DO UPDATE SET status='active', txt=excluded.txt, event_id=excluded.event_id, checked_at=excluded.checked_at, revoked_at=NULL, revoke_event_id=NULL`).bind(n.domain, pk, txts.join(" | ").slice(0, 500), ev.id, nowS, nowS).run();
    clearTierCache();
    await markFacilitatedHistory(db, n.domain); // KIMI-004: a DNS claim also demotes earlier facilitated 421s
  }
  return { status: dryRunStatus(opts.dryRun), body: { ok: true, domain: n.domain, npub, status: "active", method: "dns", txt_name: name, dry_run: !!opts.dryRun, stored: !opts.dryRun, trust: "trust_tier becomes verified (store claim: DNS TXT)" } };
}
const dryRunStatus = (d?: boolean) => (d ? 200 : 201);

export async function claimStatus(db: D1Database | undefined, domain: string) {
  if (!db) return [];
  try { return ((await db.prepare("SELECT pubkey, status, method, claimed_at, checked_at, revoked_at FROM store_claims WHERE domain = ?").bind(domain).all<Record<string, unknown>>()).results ?? []).map((r) => ({ npub: hexToNpub(String(r.pubkey)), status: r.status, method: r.method, claimed_at: new Date(Number(r.claimed_at) * 1000).toISOString(), checked_at: new Date(Number(r.checked_at) * 1000).toISOString(), revoked_at: r.revoked_at ? new Date(Number(r.revoked_at) * 1000).toISOString() : null })); } catch { return []; }
}

/** KIMI-010: atomic throttles before any DNS-over-HTTPS lookup: per domain per 10 min (default 1) and 120 per hour overall. */
async function recheckThrottled(db: D1Database, domain: string, nowS: number, perDomain = 1, prefix = "dns"): Promise<boolean> {
  try {
    return !!(await takeAll(db, [{ k: `${prefix}:d:${domain.toLowerCase()}:${Math.floor(nowS / 600)}`, limit: perDomain, ttlS: 1200 }, { k: `${prefix}:g:${Math.floor(nowS / 3600)}`, limit: 120, ttlS: 7200 }], nowS));
  } catch { return true; /* KIMI-010 / R6-007: fail closed: no throttle, no DNS lookup */ }
}
