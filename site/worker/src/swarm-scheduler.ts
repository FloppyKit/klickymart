/** GO-KM-SWARM-3: conflict / slack / spot-check work feed for Map Bot.
 *
 * Bearer-gated. No numeric reputation score. No majority vote. Trust-list edits are not performed here
 * (the referee drafts them offline and never signs or publishes).
 *
 * KM-009 (relay-ingest.ts): a kind 31420 whose d is not already in the index is rejected, so a
 * demand_domains row with reason `not-in-index` never has a site_records row. Those domains always
 * flow to `slack`. Do not relax KM-009 for untrusted pubkeys — that would open arbitrary-domain D1 spam.
 * Indexed reads only: demand_domains via idx_dd_state_hits (cap 200); site_records via pubkey IN
 * chunks of 90 plus created_at (PK leading column) or pubkey = ? AND d IN (FloppyKit baseline).
 * Never SELECT * FROM site_records, never WHERE pubkey != ?, never nostr_events kind 420.
 */
import { firstBlockerKind } from "../../../packages/core/src/explain";
import {
  DEFAULT_CRAWLER_PUBKEY_HEX,
  extractFollowSetPubkeys,
  NOSTR_KIND_FOLLOW_SET,
  parseNip51Coordinate,
  selectBestFollowSetEvent,
  type FollowSetCandidate,
} from "../../../packages/core/src/trusted-crawlers";
import { readDemandQueue, type DemandRow } from "./demand";
import { FOLLOW_SET_MEMBER_CAP, type FollowEvent } from "./follow-sets";
import { verifyNostrEvent } from "./nostr-verify";
import { visibleSql } from "./takedown";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export const SWARM_DEFAULT_FRESHNESS_DAYS = 30;
export const SWARM_DEFAULT_SPOTCHECK_PCT = 5;
export const SWARM_DEFAULT_LIMIT = 100;
export const SWARM_SPOTCHECK_CAP = 25;
export const SWARM_DEMAND_CAP = 200;
export const SWARM_RECORD_CAP = 200;
export const SWARM_PUBKEY_CHUNK = 90;
export const SWARM_FUTURE_SKEW_S = 600;
export const KM009_NOTE =
  "KM-009: not-in-index demand_domains never have site_records rows and always flow to slack. KM-009 is not relaxed for untrusted pubkeys.";

const HEX64 = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface SwarmWorkEnv {
  DB?: D1Database;
  /** Bearer for this route. Also the HMAC fallback when SWARM_SPOTCHECK_SALT is unset. Not an edge-cache key. */
  INGEST_TOKEN?: string;
  /** Server-only HMAC key for the daily spot-check sample. Not an edge-cache CONFIG_KEY. */
  SWARM_SPOTCHECK_SALT?: string;
  KM_SWARM_TRUST_LIST?: string;
  KM_SWARM_TRUSTED_PUBKEYS?: string;
  CRAWLER_PUBKEY_HEX?: string;
}

export interface FactSet {
  status: string | null;
  guest: boolean | null;
  first_blocker: string | null;
  bolt11_no_browser: boolean | null;
  co: number | null;
}

export interface SwarmAuthor {
  pubkey: string;
  created_at: number;
  id: string;
  facts: FactSet;
}

export interface SwarmWorkItem {
  domain: string;
  bucket: "conflict" | "slack" | "spotcheck";
  conflicting_fields?: string[];
  authors?: SwarmAuthor[];
  reason?: string;
  hits?: number;
  target_pubkey?: string;
  target_event_id?: string;
  target_created_at?: number;
  claimed?: FactSet;
}

export interface SwarmWorkMeta {
  skipped_covered_by_swarm: number;
  buckets: { conflict: number; slack: number; spotcheck: number };
  emitted: { conflict: number; slack: number; spotcheck: number; total: number };
  freshness_days: number;
  spotcheck_pct: number;
  date: string;
  limit: number;
  trusted_count: number;
  spotcheck_cap: number;
  record_read_cap: number;
  demand_read_cap: number;
  truncated: boolean;
  warning?: string;
  km009: string;
  numeric_reputation_score: null;
}

export interface SwarmWorkOk {
  items: SwarmWorkItem[];
  meta: SwarmWorkMeta;
}

export interface SwarmQuery {
  freshnessDays: number;
  spotcheckPct: number;
  limit: number;
  date: string;
  format: "ndjson" | "json";
}

interface StoredRow {
  pubkey: string;
  d: string;
  id: string;
  created_at: number;
  raw_json: string;
}

interface ParsedRec {
  pubkey: string;
  domain: string;
  id: string;
  created_at: number;
  facts: FactSet;
  floppykit: boolean;
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): { ok: true; n: number } | { ok: false } {
  if (raw === null || raw.trim() === "") return { ok: true, n: fallback };
  if (!/^-?\d+$/.test(raw.trim())) return { ok: false };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { ok: false };
  return { ok: true, n: Math.max(min, Math.min(max, n)) };
}

export function utcDate(nowS: number): string {
  return new Date(nowS * 1000).toISOString().slice(0, 10);
}

export function validUtcDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Query-string tokens are ignored by the caller. This parser never reads `token`. */
export function parseSwarmWorkQuery(sp: URLSearchParams, nowS: number): { ok: true; q: SwarmQuery } | { ok: false; message: string } {
  const fresh = clampInt(sp.get("freshness_days"), SWARM_DEFAULT_FRESHNESS_DAYS, 1, 90);
  if (!fresh.ok) return { ok: false, message: "freshness_days must be an integer (clamped to 1..90)" };
  const pct = clampInt(sp.get("spotcheck_pct"), SWARM_DEFAULT_SPOTCHECK_PCT, 0, 20);
  if (!pct.ok) return { ok: false, message: "spotcheck_pct must be an integer (clamped to 0..20)" };
  const limit = clampInt(sp.get("limit"), SWARM_DEFAULT_LIMIT, 1, 300);
  if (!limit.ok) return { ok: false, message: "limit must be an integer (clamped to 1..300)" };
  const dateRaw = sp.get("date");
  const date = dateRaw === null || dateRaw.trim() === "" ? utcDate(nowS) : dateRaw.trim();
  if (!validUtcDate(date)) return { ok: false, message: "date must be YYYY-MM-DD" };
  const fmt = sp.get("format");
  if (fmt !== null && fmt !== "" && fmt !== "json" && fmt !== "ndjson") return { ok: false, message: "format must be json or ndjson" };
  return { ok: true, q: { freshnessDays: fresh.n, spotcheckPct: pct.n, limit: limit.n, date, format: fmt === "json" ? "json" : "ndjson" } };
}

/** HMAC key is SWARM_SPOTCHECK_SALT, else INGEST_TOKEN. Empty fails closed (no public SHA-256 fallback). */
export function spotcheckSecret(env: SwarmWorkEnv): string {
  return (env.SWARM_SPOTCHECK_SALT ?? "").trim() || (env.INGEST_TOKEN ?? "").trim();
}

export function spotcheckDigest(date: string, pubkey: string, domain: string, secret: string): string {
  const key = secret.trim();
  if (!key) return "";
  return bytesToHex(hmac(sha256, utf8ToBytes(key), utf8ToBytes(`km-spotcheck-v1:${date}:${pubkey}:${domain}`)));
}

/** Deterministic daily sample: first 8 hex chars as uint32, modulo 100, compared to spotcheck_pct. */
export function spotcheckSelected(date: string, pubkey: string, domain: string, pct: number, secret: string): boolean {
  if (pct <= 0 || !secret.trim()) return false;
  const n = Number.parseInt(spotcheckDigest(date, pubkey, domain, secret).slice(0, 8), 16);
  return (n % 100) < pct;
}

export function guestFact(v: unknown): boolean | null {
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  return null;
}

export function bolt11Fact(raw: Record<string, unknown> | null): boolean | null {
  if (!raw) return null;
  const v = raw.bolt11_no_browser;
  if (typeof v === "boolean") return v;
  if (v && typeof v === "object" && typeof (v as { verified?: unknown }).verified === "boolean") return (v as { verified: boolean }).verified;
  return null;
}

export function factsFromContent(content: Record<string, unknown> | null): FactSet {
  const coRaw = content?.co;
  const co = typeof coRaw === "number" && Number.isFinite(coRaw) ? coRaw : null;
  return {
    status: typeof content?.status === "string" && content.status.trim() ? content.status : null,
    guest: guestFact(content?.guest),
    first_blocker: content ? firstBlockerKind(content) : null,
    bolt11_no_browser: bolt11Fact(content),
    co,
  };
}

/** Factual allow-list only. Unknown (null) does not conflict. co conflicts only at delta >= 2. Not a vote. */
export function conflictFields(facts: FactSet[]): string[] {
  const fields: string[] = [];
  const differ = (name: string, values: (string | boolean | null)[]) => {
    const definite = values.filter((v) => v !== null);
    if (new Set(definite.map((v) => String(v))).size > 1) fields.push(name);
  };
  differ("status", facts.map((f) => f.status));
  differ("guest", facts.map((f) => f.guest));
  differ("first_blocker", facts.map((f) => f.first_blocker));
  differ("bolt11_no_browser", facts.map((f) => f.bolt11_no_browser));
  const cos = facts.map((f) => f.co).filter((n): n is number => n !== null);
  if (cos.length >= 2 && Math.max(...cos) - Math.min(...cos) >= 2) fields.push("co");
  return fields;
}

function parseCsvPubkeys(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const pk = part.trim().toLowerCase();
    if (!HEX64.test(pk) || out.includes(pk)) continue;
    out.push(pk);
    if (out.length >= FOLLOW_SET_MEMBER_CAP) break;
  }
  return out;
}

function floppykitPubkey(env: SwarmWorkEnv): string {
  const raw = (env.CRAWLER_PUBKEY_HEX ?? "").trim().toLowerCase();
  return HEX64.test(raw) ? raw : DEFAULT_CRAWLER_PUBKEY_HEX;
}

async function trustedFromList(db: D1Database, coordinate: string): Promise<{ pubkeys: string[]; warning?: string }> {
  const coord = parseNip51Coordinate(coordinate);
  if (!coord) return { pubkeys: [], warning: "KM_SWARM_TRUST_LIST is not 30000:<64-hex>:<d>" };
  let row: { raw_json: string } | null;
  try {
    row = await db.prepare(`SELECT raw_json FROM follow_sets WHERE pubkey = ? AND d = ? AND ${visibleSql("follow_sets")}`)
      .bind(coord.pubkey, coord.d).first<{ raw_json: string }>();
  } catch {
    return { pubkeys: [], warning: "follow set storage unavailable" };
  }
  if (!row) return { pubkeys: [], warning: "swarm trust list is not stored" };
  let ev: FollowEvent;
  try { ev = JSON.parse(row.raw_json) as FollowEvent; } catch { return { pubkeys: [], warning: "stored follow set is not JSON" }; }
  const sig = verifyNostrEvent(ev, NOSTR_KIND_FOLLOW_SET);
  if (!sig.ok) return { pubkeys: [], warning: "stored follow set failed verification" };
  const winner = selectBestFollowSetEvent([ev as FollowSetCandidate], coord.pubkey, coord.d);
  if (!winner) return { pubkeys: [], warning: "stored follow set does not match the coordinate" };
  return { pubkeys: extractFollowSetPubkeys(winner, FOLLOW_SET_MEMBER_CAP) };
}

async function resolveTrusted(env: SwarmWorkEnv): Promise<{ pubkeys: string[]; warning?: string }> {
  const list = (env.KM_SWARM_TRUST_LIST ?? "").trim();
  if (list) {
    if (!env.DB) return { pubkeys: [], warning: "storage unavailable" };
    return trustedFromList(env.DB, list);
  }
  return { pubkeys: parseCsvPubkeys(env.KM_SWARM_TRUSTED_PUBKEYS) };
}

function contentOf(raw: string): Record<string, unknown> | null {
  let ev: { content?: unknown };
  try { ev = JSON.parse(raw) as { content?: unknown }; } catch { return null; }
  if (typeof ev.content === "string") {
    try {
      const c = JSON.parse(ev.content) as unknown;
      if (c && typeof c === "object" && !Array.isArray(c)) return c as Record<string, unknown>;
    } catch { return null; }
    return null;
  }
  if (ev.content && typeof ev.content === "object" && !Array.isArray(ev.content)) return ev.content as Record<string, unknown>;
  return null;
}

function parseRow(row: StoredRow, since: number, nowS: number, floppykit: string): ParsedRec | null {
  const pubkey = row.pubkey.toLowerCase();
  if (!HEX64.test(pubkey)) return null;
  if (row.created_at < since || row.created_at > nowS + SWARM_FUTURE_SKEW_S) return null;
  const domain = row.d.trim().toLowerCase();
  if (!domain) return null;
  const content = contentOf(row.raw_json);
  if (!content) return null;
  const contentD = typeof content.d === "string" ? content.d.trim().toLowerCase() : domain;
  if (contentD !== domain) return null;
  const ts = content.ts;
  if (typeof ts === "number" && Number.isFinite(ts) && (ts < since || ts > nowS + SWARM_FUTURE_SKEW_S)) return null;
  return {
    pubkey,
    domain,
    id: row.id.toLowerCase(),
    created_at: row.created_at,
    facts: factsFromContent(content),
    floppykit: pubkey === floppykit,
  };
}

async function loadByPubkey(db: D1Database, pubkeys: string[], since: number, until: number): Promise<StoredRow[]> {
  const out: StoredRow[] = [];
  let left = SWARM_RECORD_CAP;
  for (let i = 0; i < pubkeys.length && left > 0; i += SWARM_PUBKEY_CHUNK) {
    const chunk = pubkeys.slice(i, i + SWARM_PUBKEY_CHUNK);
    const ph = chunk.map(() => "?").join(",");
    const q = await db.prepare(
      `SELECT pubkey, d, id, created_at, raw_json FROM site_records WHERE pubkey IN (${ph}) AND created_at >= ? AND created_at <= ? AND ${visibleSql("site_records")} ORDER BY created_at DESC LIMIT ?`,
    ).bind(...chunk, since, until, left).all<StoredRow>();
    const rows = q.results ?? [];
    out.push(...rows);
    left -= rows.length;
  }
  return out;
}

function demandCoveredSql(pubkeys: string[], exists: "EXISTS" | "NOT EXISTS"): string {
  const ph = pubkeys.map(() => "?").join(",");
  return `${exists} (
        SELECT 1 FROM site_records sr
        WHERE sr.d = dd.domain
          AND sr.pubkey IN (${ph})
          AND sr.created_at >= ?
          AND sr.created_at <= ?
          AND ${visibleSql("sr")}
      )`;
}

/** Pending demand the trusted swarm has not covered inside the freshness window. SQL filters before LIMIT. */
async function loadUncoveredDemand(db: D1Database, pubkeys: string[], since: number, until: number, limit: number): Promise<DemandRow[]> {
  const q = await db.prepare(
    `SELECT dd.domain, dd.reason, dd.hits, dd.first_seen_at, dd.last_seen_at, dd.state
     FROM demand_domains dd
     WHERE dd.state = 'pending'
       AND ${demandCoveredSql(pubkeys, "NOT EXISTS")}
     ORDER BY dd.hits DESC, dd.last_seen_at DESC
     LIMIT ?`,
  ).bind(...pubkeys, since, until, limit).all<DemandRow>();
  return q.results ?? [];
}

/** Covered pending domains, capped at 500 so telemetry cannot scan the table. Conflicts are excluded by the caller. */
async function loadCoveredDemandDomains(db: D1Database, pubkeys: string[], since: number, until: number): Promise<string[]> {
  const q = await db.prepare(
    `SELECT dd.domain
     FROM demand_domains dd
     WHERE dd.state = 'pending'
       AND ${demandCoveredSql(pubkeys, "EXISTS")}
     LIMIT 500`,
  ).bind(...pubkeys, since, until).all<{ domain: string }>();
  return (q.results ?? []).map((row) => row.domain);
}

async function loadBaseline(db: D1Database, pubkey: string, domains: string[], since: number): Promise<StoredRow[]> {
  const uniq = [...new Set(domains)];
  const out: StoredRow[] = [];
  for (let i = 0; i < uniq.length; i += SWARM_PUBKEY_CHUNK) {
    const chunk = uniq.slice(i, i + SWARM_PUBKEY_CHUNK);
    const ph = chunk.map(() => "?").join(",");
    const q = await db.prepare(
      `SELECT pubkey, d, id, created_at, raw_json FROM site_records WHERE pubkey = ? AND d IN (${ph}) AND created_at >= ? AND ${visibleSql("site_records")}`,
    ).bind(pubkey, ...chunk, since).all<StoredRow>();
    out.push(...(q.results ?? []));
  }
  return out;
}

function authorOf(rec: ParsedRec): SwarmAuthor {
  return { pubkey: rec.pubkey, created_at: rec.created_at, id: rec.id, facts: rec.facts };
}

export function swarmNdjsonBody(result: SwarmWorkOk): { body: string; workLines: number } {
  const lines = result.items.map((item) => JSON.stringify(item));
  return { body: lines.length ? `${lines.join("\n")}\n` : "", workLines: lines.length };
}

export function swarmJsonBody(result: SwarmWorkOk): Record<string, unknown> {
  const bucket = (name: SwarmWorkItem["bucket"]) => result.items.filter((i) => i.bucket === name);
  return {
    ok: true,
    skipped_covered_by_swarm: result.meta.skipped_covered_by_swarm,
    buckets: {
      conflict: { count: result.meta.buckets.conflict, items: bucket("conflict") },
      slack: { count: result.meta.buckets.slack, items: bucket("slack") },
      spotcheck: { count: result.meta.buckets.spotcheck, items: bucket("spotcheck") },
    },
    freshness_days: result.meta.freshness_days,
    spotcheck_pct: result.meta.spotcheck_pct,
    date: result.meta.date,
    limit: result.meta.limit,
    truncated: result.meta.truncated,
    numeric_reputation_score: null,
    km009: result.meta.km009,
    ...(result.meta.warning ? { warning: result.meta.warning } : {}),
  };
}

export async function buildSwarmWork(env: SwarmWorkEnv, q: SwarmQuery, nowS: number): Promise<{ ok: true; result: SwarmWorkOk } | { ok: false; status: number; message: string }> {
  const since = nowS - q.freshnessDays * 86400;
  const floppy = floppykitPubkey(env);
  let trusted: string[] = [];
  let warning: string | undefined;
  try {
    const resolved = await resolveTrusted(env);
    trusted = resolved.pubkeys.filter((pk) => pk !== floppy);
    warning = resolved.warning;
  } catch {
    return { ok: false, status: 503, message: "trust list storage unavailable" };
  }

  const until = nowS + SWARM_FUTURE_SKEW_S;
  const secret = spotcheckSecret(env);
  if (!secret) warning = [warning, "spot-checks disabled: SWARM_SPOTCHECK_SALT and INGEST_TOKEN are empty"].filter(Boolean).join("; ");

  let demand: DemandRow[] = [];
  let coveredDemand: string[] = [];
  try {
    if (!env.DB) demand = [];
    else if (trusted.length) {
      demand = await loadUncoveredDemand(env.DB, trusted, since, until, SWARM_DEMAND_CAP);
      coveredDemand = await loadCoveredDemandDomains(env.DB, trusted, since, until);
    } else {
      demand = await readDemandQueue(env.DB, SWARM_DEMAND_CAP);
    }
  } catch {
    return { ok: false, status: 503, message: "demand storage unavailable" };
  }

  let stored: StoredRow[] = [];
  if (env.DB && trusted.length) {
    try { stored = await loadByPubkey(env.DB, trusted, since, until); }
    catch { return { ok: false, status: 503, message: "record storage unavailable" }; }
  }
  const parsed: ParsedRec[] = [];
  const seenKey = new Set<string>();
  for (const row of stored) {
    const rec = parseRow(row, since, nowS, floppy);
    if (!rec || rec.floppykit) continue;
    const key = `${rec.pubkey}:${rec.domain}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    parsed.push(rec);
  }

  const swarmDomains = [...new Set(parsed.map((r) => r.domain))];
  if (env.DB && swarmDomains.length) {
    try {
      const baseRows = await loadBaseline(env.DB, floppy, swarmDomains, since);
      for (const row of baseRows) {
        const rec = parseRow(row, since, nowS, floppy);
        if (!rec) continue;
        const key = `${rec.pubkey}:${rec.domain}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        parsed.push(rec);
      }
    } catch {
      return { ok: false, status: 503, message: "record storage unavailable" };
    }
  }

  const byDomain = new Map<string, ParsedRec[]>();
  for (const rec of parsed) {
    const list = byDomain.get(rec.domain) ?? [];
    list.push(rec);
    byDomain.set(rec.domain, list);
  }

  const conflictDomains = new Set<string>();
  const conflicts: SwarmWorkItem[] = [];
  for (const domain of [...byDomain.keys()].sort()) {
    const recs = byDomain.get(domain) ?? [];
    if (recs.length < 2) continue;
    const fields = conflictFields(recs.map((r) => r.facts));
    if (!fields.length) continue;
    conflictDomains.add(domain);
    const authors = [...recs].sort((a, b) => a.pubkey.localeCompare(b.pubkey) || a.id.localeCompare(b.id)).map(authorOf);
    conflicts.push({ domain, bucket: "conflict", conflicting_fields: fields, authors });
  }

  const slack: SwarmWorkItem[] = [];
  for (const row of demand) {
    const domain = row.domain.trim().toLowerCase();
    if (conflictDomains.has(domain)) continue;
    slack.push({ domain, bucket: "slack", reason: row.reason, hits: row.hits });
  }
  let skipped = 0;
  for (const domain of coveredDemand) {
    if (!conflictDomains.has(domain.trim().toLowerCase())) skipped++;
  }

  const spotPool: { rec: ParsedRec; digest: string }[] = [];
  if (q.spotcheckPct > 0 && secret) {
    const bestByDomain = new Map<string, { rec: ParsedRec; digest: string }>();
    for (const rec of parsed) {
      if (rec.floppykit || conflictDomains.has(rec.domain)) continue;
      if (!spotcheckSelected(q.date, rec.pubkey, rec.domain, q.spotcheckPct, secret)) continue;
      const digest = spotcheckDigest(q.date, rec.pubkey, rec.domain, secret);
      const prev = bestByDomain.get(rec.domain);
      if (!prev || digest < prev.digest) bestByDomain.set(rec.domain, { rec, digest });
    }
    spotPool.push(...[...bestByDomain.values()].sort((a, b) => a.digest.localeCompare(b.digest) || a.rec.domain.localeCompare(b.rec.domain)));
  }
  const spotcheck: SwarmWorkItem[] = spotPool.slice(0, SWARM_SPOTCHECK_CAP).map(({ rec }) => ({
    domain: rec.domain,
    bucket: "spotcheck",
    target_pubkey: rec.pubkey,
    target_event_id: rec.id,
    target_created_at: rec.created_at,
    claimed: rec.facts,
  }));

  const ordered = [...conflicts, ...slack, ...spotcheck];
  const items = ordered.slice(0, q.limit);
  const emitted = {
    conflict: items.filter((i) => i.bucket === "conflict").length,
    slack: items.filter((i) => i.bucket === "slack").length,
    spotcheck: items.filter((i) => i.bucket === "spotcheck").length,
    total: items.length,
  };
  const meta: SwarmWorkMeta = {
    skipped_covered_by_swarm: skipped,
    buckets: { conflict: conflicts.length, slack: slack.length, spotcheck: spotcheck.length },
    emitted,
    freshness_days: q.freshnessDays,
    spotcheck_pct: q.spotcheckPct,
    date: q.date,
    limit: q.limit,
    trusted_count: trusted.length,
    spotcheck_cap: SWARM_SPOTCHECK_CAP,
    record_read_cap: SWARM_RECORD_CAP,
    demand_read_cap: SWARM_DEMAND_CAP,
    truncated: ordered.length > items.length,
    ...(warning ? { warning } : {}),
    km009: KM009_NOTE,
    numeric_reputation_score: null,
  };
  return { ok: true, result: { items, meta } };
}
