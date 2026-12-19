/** GO-KM-UTILITY-3 Option C1: private crawl-demand queue.
 * Unsigned flag_stale_checkout only queues a polite crawler recheck. It never displays publicly and never
 * touches reviews, trust, or rank. Demand rows store a bare domain, a closed reason, and integer counts. */
import { GATE_BLOCKLIST } from "./submit-blocklist";
import { ipHash, normalizeSubmitDomain } from "./submissions";
import { takeAll, utcDayOf, type Limit } from "./ratelimit";

export const DEMAND_DEDUPE_S = 600;
export const DEMAND_DAILY_CAP = 500;
export const DEMAND_READ_LIMIT = 200;
export const FLAG_NOTE_MAX = 140;
export const FLAG_IP_PER_HOUR = 5;
export const FLAG_GLOBAL_PER_DAY = 100;
export const STALE_RECORD_S = 30 * 86400;

export const RECHECK_STAGES = ["product", "cart", "checkout", "payment"] as const;
export const RECHECK_BLOCKERS = ["captcha", "login-wall", "robots", "payment-failed", "out-of-stock", "changed-url"] as const;
export type RecheckStage = (typeof RECHECK_STAGES)[number];
export type RecheckBlocker = (typeof RECHECK_BLOCKERS)[number];

export const CONTRIBUTE_HINT = {
  ranking_weight: 0 as const,
  public_display: false as const,
  zero_key: "submit_store or flag_stale_checkout queues our crawler to map or re-verify this store so a later run can skip a broken checkout. No key. An unsigned flag is never shown on the store card and never changes rank, trust, or reviews.",
  signed_nostr: "build_experience_note + submit_review publishes a portable kind 422 field note. Attach a lud16 Lightning address on your profile to accept optional tips from users the note helps. Tips never move rank.",
};

export function contributeHintFor(input: { verdict?: unknown; checkout_known?: unknown; record_ts?: unknown }, nowS = Math.floor(Date.now() / 1000)): typeof CONTRIBUTE_HINT | undefined {
  const stale = typeof input.record_ts === "number" && nowS - input.record_ts > STALE_RECORD_S;
  if (input.verdict === "not-in-index" || input.checkout_known === false || stale) return CONTRIBUTE_HINT;
  return undefined;
}

/** Only the token `self` skips demand telemetry. Spoofable, so it never skips rate limits or auth. */
export function isSelfDemandSource(header: string | null | undefined): boolean {
  return (header ?? "").trim().toLowerCase() === "self";
}

export interface GatedDomain { domain: string; host: string }

/** Strict public registrable domain. Not check.ts normalizeDomainInput (that accepts IPs and reserved names). */
export function gateDemandDomain(input: unknown): GatedDomain | null {
  const n = normalizeSubmitDomain(input);
  if (!n.ok) return null;
  if (GATE_BLOCKLIST[n.domain] || GATE_BLOCKLIST[n.input_host]) return null;
  return { domain: n.domain, host: n.input_host };
}

const memSeen = new Map<string, number>();
let dayStamp = "";
let dayNew = 0;

export function resetDemandState(): void {
  memSeen.clear();
  dayStamp = "";
  dayNew = 0;
}

function rollDay(nowS: number): void {
  const day = utcDayOf(nowS * 1000);
  if (day !== dayStamp) { dayStamp = day; dayNew = 0; }
}

function recentlySeen(domain: string, nowS: number): boolean {
  const prev = memSeen.get(domain);
  return prev !== undefined && nowS - prev < DEMAND_DEDUPE_S;
}

function markSeen(domain: string, nowS: number): void {
  if (memSeen.size > 4000) {
    for (const [k, t] of memSeen) if (nowS - t >= DEMAND_DEDUPE_S) memSeen.delete(k);
    if (memSeen.size > 4000) memSeen.clear();
  }
  memSeen.set(domain, nowS);
}

export interface DemandItem { domain: string; reason: string }

/** Misses and shallow stores only. Invalid, blocklisted, IP, and reserved names are dropped. */
export function demandItemsFromChecks(bodies: Record<string, unknown>[]): DemandItem[] {
  const out: DemandItem[] = [];
  const seen = new Set<string>();
  for (const b of bodies) {
    if (!b || b.error) continue;
    const shown = typeof b.domain === "string" ? b.domain : "";
    const gated = gateDemandDomain(shown);
    if (!gated) continue;
    let domain = "";
    let reason = "";
    if (b.verdict === "not-in-index") {
      domain = gated.domain;
      reason = "not-in-index";
    } else if (b.checkout_known === false) {
      if (!gateDemandDomain(shown)) continue;
      domain = shown;
      reason = "shallow-checkout";
    } else continue;
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    out.push({ domain, reason });
  }
  return out;
}

async function reserveNew(db: D1Database, n: number, nowS: number): Promise<boolean> {
  if (n <= 0) return true;
  const day = utcDayOf(nowS * 1000);
  const row = await db.prepare(
    "INSERT INTO rate_limits (k, n, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = n + ? WHERE rate_limits.n + ? <= ? RETURNING n",
  ).bind(`demand:new:${day}`, n, nowS + 2 * 86400, n, n, DEMAND_DAILY_CAP).first<{ n: number }>();
  return !!row;
}

/** One bound upsert for the whole batch. In-isolate 10-minute dedupe, SQL-gated hits+1, daily insert cap without COUNT(*). */
export async function recordDemand(db: D1Database | undefined, items: DemandItem[], nowS = Math.floor(Date.now() / 1000)): Promise<void> {
  if (!db || !items.length) return;
  rollDay(nowS);
  const room = DEMAND_DAILY_CAP - dayNew;
  if (room <= 0) return;
  const batch = items.filter((it) => it.domain && it.reason && !recentlySeen(it.domain, nowS)).slice(0, Math.min(10, room));
  if (!batch.length) return;
  for (const it of batch) markSeen(it.domain, nowS);
  const values = batch.map(() => "(?, ?, 1, ?, ?, 'pending')").join(", ");
  const binds: (string | number)[] = [];
  for (const it of batch) binds.push(it.domain, it.reason, nowS, nowS);
  const sql = `INSERT INTO demand_domains (domain, reason, hits, first_seen_at, last_seen_at, state) VALUES ${values}
    ON CONFLICT(domain) DO UPDATE SET
      hits = demand_domains.hits + 1,
      last_seen_at = excluded.last_seen_at,
      reason = excluded.reason,
      state = 'pending'
    WHERE demand_domains.last_seen_at <= excluded.last_seen_at - ${DEMAND_DEDUPE_S}
    RETURNING domain, first_seen_at`;
  try {
    const res = await db.prepare(sql).bind(...binds).all<{ domain: string; first_seen_at: number }>();
    const created = (res.results ?? []).filter((r) => r.first_seen_at === nowS);
    if (!created.length) return;
    if (!(await reserveNew(db, created.length, nowS))) {
      const ph = created.map(() => "?").join(",");
      await db.prepare(`DELETE FROM demand_domains WHERE first_seen_at = ? AND hits = 1 AND domain IN (${ph})`).bind(nowS, ...created.map((r) => r.domain)).run();
      dayNew = DEMAND_DAILY_CAP;
      return;
    }
    dayNew += created.length;
  } catch { /* migration pending: the public read still stands */ }
}

const URL_RE = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9.-]+\.[a-z]{2,}(?:\/\S*)?/gi;
const SPAM_RE = /\b(casino|viagra|cialis|porn|xxx|escort|payday loan|crypto giveaway|airdrop|double your|forex signals?|seo services?|backlinks?|buy followers|onlyfans|replica watches)\b/gi;
const CTRL_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Strip URLs, spam terms, and bidi/control characters. The result is never stored (C1 keeps domain + enum reason only). */
export function scrubFlagNote(note: string): string {
  return note.replace(URL_RE, " ").replace(SPAM_RE, " ").replace(CTRL_RE, " ").replace(/\s+/g, " ").trim();
}

export function flagLimitKeys(ipBucket: string, nowS: number): Limit[] {
  const hour = Math.floor(nowS / 3600);
  const day = utcDayOf(nowS * 1000);
  return [
    { k: `demand:flag:ip:${ipBucket}:${hour}`, limit: FLAG_IP_PER_HOUR, ttlS: 7200 },
    { k: `demand:flag:g:${day}`, limit: FLAG_GLOBAL_PER_DAY, ttlS: 2 * 86400 },
  ];
}

const QUEUED = { ok: true, queued_for_crawler: true, ranking_weight: 0, public_display: false } as const;

export async function handleFlagStale(
  db: D1Database | undefined,
  input: unknown,
  ctx: { salt: string; ip: string | null; inIndex: (host: string) => string | null; nowS?: number; productionSaltMissing?: boolean },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const fail = (status: number, code: string, message: string) => ({ status, body: { ok: false, queued_for_crawler: false, ranking_weight: 0, public_display: false, error: { code, message } } });
  if (ctx.productionSaltMissing) return fail(503, "not_configured", "rate-limit salt (SUBMIT_SALT) not configured");
  if (!db) return fail(503, "no_db", "storage unavailable");
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail(400, "bad_json", "body must be a JSON object");
  const o = input as Record<string, unknown>;
  const gated = gateDemandDomain(o.domain);
  if (!gated) return fail(400, "bad_domain", "domain must be a public store hostname already in the index");
  const indexed = ctx.inIndex(gated.host) ?? ctx.inIndex(gated.domain);
  if (!indexed || !gateDemandDomain(indexed)) return fail(400, "not_in_index", "flag_stale_checkout only queues a recheck for a store already in the index");
  if (typeof o.stage !== "string" || !(RECHECK_STAGES as readonly string[]).includes(o.stage)) return fail(400, "bad_stage", "stage must be product, cart, checkout, or payment");
  if (typeof o.blocker !== "string" || !(RECHECK_BLOCKERS as readonly string[]).includes(o.blocker)) return fail(400, "bad_blocker", "blocker must be captcha, login-wall, robots, payment-failed, out-of-stock, or changed-url");
  if (o.note !== undefined && o.note !== null) {
    if (typeof o.note !== "string") return fail(400, "bad_note", "note must be a string of at most 140 characters");
    if (o.note.length > FLAG_NOTE_MAX) return fail(400, "bad_note", "note must be at most 140 characters");
    scrubFlagNote(o.note); // stripped and discarded: C1 does not store note text
  }
  const nowS = ctx.nowS ?? Math.floor(Date.now() / 1000);
  const bucket = ipHash(ctx.ip, ctx.salt, nowS * 1000) ?? "noip";
  const hit = await takeAll(db, flagLimitKeys(bucket, nowS), nowS);
  if (hit) return fail(429, "rate_limited", hit.k.startsWith("demand:flag:ip:") ? `max ${FLAG_IP_PER_HOUR} recheck flags per hour` : `max ${FLAG_GLOBAL_PER_DAY} recheck flags per day`);
  const reason = `stale-report:${o.blocker}`;
  try {
    await db.prepare(
      `INSERT INTO demand_domains (domain, reason, hits, first_seen_at, last_seen_at, state) VALUES (?, ?, 1, ?, ?, 'pending')
       ON CONFLICT(domain) DO UPDATE SET
         hits = demand_domains.hits + 1,
         last_seen_at = excluded.last_seen_at,
         reason = excluded.reason,
         state = 'pending'`,
    ).bind(indexed, reason, nowS, nowS).run();
  } catch {
    return fail(503, "storage_error", "demand queue is not ready");
  }
  return { status: 200, body: { ...QUEUED } };
}

export interface DemandRow { domain: string; reason: string; hits: number; first_seen_at: number; last_seen_at: number; state: string }

/** Top pending domains for Map Bot. No note column. Caller must have already authenticated. */
export async function readDemandQueue(db: D1Database | undefined, limit = DEMAND_READ_LIMIT): Promise<DemandRow[]> {
  if (!db) return [];
  const n = Math.max(1, Math.min(DEMAND_READ_LIMIT, limit));
  const res = await db.prepare(
    "SELECT domain, reason, hits, first_seen_at, last_seen_at, state FROM demand_domains WHERE state = 'pending' ORDER BY hits DESC, last_seen_at DESC LIMIT ?",
  ).bind(n).all<DemandRow>();
  return res.results ?? [];
}

/** Constant-time Bearer compare. Length mismatch still scans the expected token. Never accepts a query-string token. */
export function bearerOk(header: string | null, token: string): boolean {
  const enc = new TextEncoder();
  const got = enc.encode(header ?? "");
  const exp = enc.encode(`Bearer ${token}`);
  const n = Math.max(got.length, exp.length);
  let diff = got.length ^ exp.length;
  for (let i = 0; i < n; i++) diff |= (got[i] ?? 0) ^ (exp[i] ?? 0);
  return diff === 0;
}
