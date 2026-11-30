import { takeAll } from "./ratelimit";
import { markFacilitatedHistory } from "./facilitate";
/** GO-KM-CLAIM-EASY: page proofs for store claims (beside dns-claim.ts).
 * GO-KM-CLAIM-FLOAT: the proof is ONE line, key and float hash together (same line as the DNS TXT):
 *   klickymart-claim=<npub>;float=sha256:<CLAIM_FLOAT_SHA256>
 * Owner: put that line in EITHER
 *   - https://<domain>/.well-known/klickymart.txt (same line as the DNS TXT), or
 *   - <meta name="klickymart-claim" content="<full canonical line>"> on the homepage https://<domain>/
 * then POST a kind 1423 signed by that key with tags [["r", domain], ["claim", "page"]].
 * Revoke with [["claim", "revoke"]] signed by the same key. The claim is a signed event from the same key, so a
 * stranger cannot attach their key to a line they did not publish. robots.txt is read first with our honest UA and a
 * disallow means no proof (no retry past it); error or 403 on the proof URL also means no proof. Ownership only: the
 * claim does not move a store up the list (same as a DNS claim). */
import { verifyNostrEvent } from "./nostr-verify";
import { NOSTR_KIND_STORE_SUGGESTION } from "./nostr-kinds";
import { hexToNpub } from "./claim";
import { normalizeSubmitDomain, clearTierCache } from "./submissions";
import { txtNames, claimLine } from "./dns-claim";
import { robotsAllows } from "./recheck";
import { readCapped } from "./capped-read";

/** Same honest UA/token as the crawler, the NIP-05 checker and the recheck (KM-016). */
export const PAGE_UA = "FloppyKitMapBot/0.2 Agent/KlickyBot (+https://klickymart.com/bot; bot@klickymart.com)";
export const PAGE_TOKEN = "floppykitmapbot";
export const WELL_KNOWN_PATH = "/.well-known/klickymart.txt";
export const PAGE_META_NAME = "klickymart-claim";
const TIMEOUT_MS = 10000;
const MAX_BYTES = 200_000;

export type PageFetch = (url: string, init?: RequestInit) => Promise<Response>;
export type PageProof =
  | { ok: true; where: "well-known" | "meta"; url: string; line: string }
  | { ok: false; code: "robots_disallowed" | "page_error" | "not_found"; message: string; robots_status?: number | null; well_known_status?: number | null; home_status?: number | null };

/** `<meta name="klickymart-claim" content="klickymart-claim=<npub>;float=sha256:...">` on the homepage; the content is
 * the full canonical proof line (key + float hash), and attribute order and quoting are free. */
export function metaClaim(html: string, npub: string, hex?: string): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs: Record<string, string> = {};
    for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) attrs[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
    if (attrs.name?.toLowerCase() !== PAGE_META_NAME) continue;
    const content = attrs.content ?? "";
    if (txtNames(npub, [content], hex)) return tag.slice(0, 300);
  }
  return null;
}

/** One live page proof check: robots.txt first (10s timeout, honest UA), then the well-known file, then the homepage meta. */
export async function pageProof(domain: string, npub: string, hex: string, opts: { fetch?: PageFetch } = {}): Promise<PageProof> {
  const f = opts.fetch ?? fetch;
  const base = `https://${domain}`;
  const get = (u: string) => f(u, { headers: { "User-Agent": PAGE_UA }, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
  let robotsStatus: number | null = null;
  try {
    const r = await get(`${base}/robots.txt`);
    robotsStatus = r.status;
    if (r.status === 200) {
      const txt = (await readCapped(r, MAX_BYTES)) ?? "";
      const wk = robotsAllows(txt, PAGE_TOKEN, WELL_KNOWN_PATH);
      const home = robotsAllows(txt, PAGE_TOKEN, "/");
      if (!wk.allows || !home.allows) return { ok: false, code: "robots_disallowed", message: `robots.txt does not allow ${wk.allows ? "/" : WELL_KNOWN_PATH}`, robots_status: robotsStatus };
    } else if (!(r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 403 && r.status !== 429)) {
      return { ok: false, code: "robots_disallowed", message: `robots.txt answered ${r.status}; treated as disallowed`, robots_status: robotsStatus }; // 401/403/429/5xx = disallow (G1)
    }
  } catch { return { ok: false, code: "page_error", message: "robots.txt fetch failed or timed out", robots_status: null }; }
  let wellKnownStatus: number | null = null;
  try {
    const r = await get(`${base}${WELL_KNOWN_PATH}`);
    wellKnownStatus = r.status;
    if (r.status === 200) {
      const txt = await readCapped(r, MAX_BYTES);
      if (txt !== null) {
        const hit = txt.split(/\r?\n/).map((l) => l.trim()).find((l) => l && txtNames(npub, [l], hex));
        if (hit) return { ok: true, where: "well-known", url: `${base}${WELL_KNOWN_PATH}`, line: hit.slice(0, 300) };
      }
    }
  } catch { /* 403/error/timeout on the file = no proof from this surface; the homepage meta is still a proof */ }
  let homeStatus: number | null = null;
  try {
    const r = await get(`${base}/`);
    homeStatus = r.status;
    if (r.status === 200) {
      const html = await readCapped(r, MAX_BYTES);
      const hit = html === null ? null : metaClaim(html, npub, hex);
      if (hit) return { ok: true, where: "meta", url: `${base}/`, line: hit };
    }
  } catch { /* no homepage proof */ }
  return { ok: false, code: "not_found", message: `no page proof at ${base}${WELL_KNOWN_PATH} or in the homepage meta; publish one line: ${claimLine(npub)}`, robots_status: robotsStatus, well_known_status: wellKnownStatus, home_status: homeStatus };
}

type Res = { status: number; body: Record<string, unknown> };
export async function handlePageClaim(db: D1Database | undefined, body: Record<string, unknown>, opts: { fetch?: PageFetch; dryRun?: boolean; now?: number } = {}): Promise<Res> {
  const now = opts.now ?? Date.now(); const nowS = Math.floor(now / 1000);
  const bad = (code: string, message: string, status = 400): Res => ({ status, body: { ok: false, error: { code, message } } });
  if (!db) return bad("storage_error", "claims storage not ready", 503);
  // Re-check without an event: re-verify active page claims for a domain; line gone -> page-removed.
  if (!body.event) {
    const n = normalizeSubmitDomain(body.domain);
    if (!n.ok) return bad(n.code, n.message);
    const rows = (await db.prepare("SELECT pubkey FROM store_claims WHERE domain = ? AND status = 'active' AND method = 'page'").bind(n.domain).all<{ pubkey: string }>()).results ?? [];
    if (!rows.length) return { status: 200, body: { ok: true, domain: n.domain, rechecked: [], dry_run: !!opts.dryRun } }; // no fetch when nothing to re-check
    if (await recheckThrottled(db, n.domain, nowS)) return bad("rate_limited", "re-check limit: once per domain per 10 minutes, 120 per hour overall", 429);
    const out = [];
    for (const r of rows) {
      const proof = await pageProof(n.domain, hexToNpub(r.pubkey), r.pubkey, { fetch: opts.fetch });
      if (!opts.dryRun) await db.prepare(proof.ok ? "UPDATE store_claims SET checked_at = ? WHERE domain = ? AND pubkey = ?" : "UPDATE store_claims SET status = 'page-removed', checked_at = ?, revoked_at = ? WHERE domain = ? AND pubkey = ?").bind(...(proof.ok ? [nowS, n.domain, r.pubkey] : [nowS, nowS, n.domain, r.pubkey])).run();
      out.push({ npub: hexToNpub(r.pubkey), status: proof.ok ? "active" : "page-removed", ...(proof.ok ? { where: proof.where, url: proof.url } : { code: proof.code, message: proof.message }) });
    }
    if (!opts.dryRun) clearTierCache();
    return { status: 200, body: { ok: true, domain: n.domain, rechecked: out, dry_run: !!opts.dryRun } };
  }
  { // admission limit before signature checks and page fetches for signed claims (per claimed domain + global)
    const tags = (body.event as { tags?: unknown })?.tags;
    const rd = Array.isArray(tags) ? String((tags.find((t) => Array.isArray(t) && t[0] === "r") as string[] | undefined)?.[1] ?? "") : "";
    if (await recheckThrottled(db, rd, nowS, 10, "pageev")) return bad("rate_limited", "claim limit reached; try again later", 429);
  }
  const ev = body.event as { id: string; pubkey: string; kind: number; created_at: number; tags: string[][]; content: string; sig: string };
  if (JSON.stringify(ev).length > 4096) return bad("too_large", "event too large", 413);
  if (/nsec1/i.test(JSON.stringify(body))) return bad("secret_sent", "never send a secret key");
  const v = verifyNostrEvent(ev as never, NOSTR_KIND_STORE_SUGGESTION);
  if (!v.ok) return bad("bad_signature", `${v.reason} (expected a signed kind ${NOSTR_KIND_STORE_SUGGESTION})`);
  if (Math.abs(ev.created_at - nowS) > 86400) return bad("bad_time", "claim events must be created within the last 24 hours");
  const action = ev.tags.find((t) => t[0] === "claim")?.[1];
  if (action !== "page" && action !== "revoke") return bad("bad_claim", 'needs a ["claim", "page"] or ["claim", "revoke"] tag');
  const n = normalizeSubmitDomain(ev.tags.find((t) => t[0] === "r")?.[1]);
  if (!n.ok) return bad(n.code, n.message);
  if (n.input_host !== n.domain) return bad("bad_domain", "claim the registrable domain itself (no sub-domain)");
  const pk = ev.pubkey.toLowerCase(); const npub = hexToNpub(pk);
  if (action === "revoke") {
    const cur = await db.prepare("SELECT status FROM store_claims WHERE domain = ? AND pubkey = ?").bind(n.domain, pk).first<{ status: string }>();
    if (!cur) return bad("not_found", "no claim by this key for this domain", 404);
    if (!opts.dryRun) { await db.prepare("UPDATE store_claims SET status = 'revoked', revoked_at = ?, revoke_event_id = ?, checked_at = ? WHERE domain = ? AND pubkey = ?").bind(nowS, ev.id, nowS, n.domain, pk).run(); clearTierCache(); }
    return { status: 200, body: { ok: true, domain: n.domain, npub, status: "revoked", previous: cur.status, dry_run: !!opts.dryRun, stored: !opts.dryRun } };
  }
  const proof = await pageProof(n.domain, npub, pk, { fetch: opts.fetch });
  if (!proof.ok) {
    const status = proof.code === "page_error" ? 502 : 422;
    return { status, body: { ok: false, domain: n.domain, npub, error: { code: proof.code, message: proof.message }, proof: { well_known: `${baseOf(n.domain)}${WELL_KNOWN_PATH}`, meta: `${baseOf(n.domain)}/`, robots_status: proof.robots_status ?? null, well_known_status: proof.well_known_status ?? null, home_status: proof.home_status ?? null } } };
  }
  if (!opts.dryRun) {
    await db.prepare(`INSERT INTO store_claims (domain,pubkey,method,status,txt,event_id,claimed_at,checked_at) VALUES (?,?,'page','active',?,?,?,?)
      ON CONFLICT(domain,pubkey) DO UPDATE SET status='active', txt=excluded.txt, event_id=excluded.event_id, checked_at=excluded.checked_at, revoked_at=NULL, revoke_event_id=NULL`).bind(n.domain, pk, `${proof.where}: ${proof.line}`.slice(0, 500), ev.id, nowS, nowS).run();
    clearTierCache();
    await markFacilitatedHistory(db, n.domain); // a page claim also demotes earlier facilitated 421s, like a DNS claim
  }
  return { status: dryRunStatus(opts.dryRun), body: { ok: true, domain: n.domain, npub, status: "active", method: "page", proof: { where: proof.where, url: proof.url }, dry_run: !!opts.dryRun, stored: !opts.dryRun, trust: "trust_tier becomes verified (store claim: page)" } };
}
const baseOf = (domain: string) => `https://${domain}`;
const dryRunStatus = (d?: boolean) => (d ? 200 : 201);

/** Atomic throttles before any page fetch: per domain per 10 min (default 1) and 120 per hour overall. */
async function recheckThrottled(db: D1Database, domain: string, nowS: number, perDomain = 1, prefix = "page"): Promise<boolean> {
  try {
    return !!(await takeAll(db, [{ k: `${prefix}:d:${domain.toLowerCase()}:${Math.floor(nowS / 600)}`, limit: perDomain, ttlS: 1200 }, { k: `${prefix}:g:${Math.floor(nowS / 3600)}`, limit: 120, ttlS: 7200 }], nowS));
  } catch { return true; /* fail closed: no throttle, no page fetch */ }
}
