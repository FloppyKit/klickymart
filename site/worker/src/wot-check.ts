/** Opt-in Web-of-Trust overlay for GET /check?trust= and MCP check_domain. Read-time only.
 * Default /check (no trust, no fallback) must not call this module: it would add D1 reads.
 * Selection is selectBestCrawlEvents: list order, then NIP-01. No score. Tips never rank. */
import { firstBlockerKind } from "../../../packages/core/src/explain";
import type { IndexRow } from "./index-mem";
import { normalize } from "../../../packages/core/src/normalize";
import {
  DEFAULT_CRAWLER_PUBKEY_HEX,
  extractFollowSetPubkeys,
  NOSTR_KIND_FOLLOW_SET,
  parseNip51Coordinate,
  selectBestCrawlEvents,
  selectBestFollowSetEvent,
  type FollowSetCandidate,
} from "../../../packages/core/src/trusted-crawlers";
import type { Snapshot } from "./index-mem";
import { normalizeDomainInput } from "./check";
import { unknownReadiness } from "./readiness";
import { visibleSql } from "./takedown";
import { npubToHex } from "./trust-tier";
import { ipHash } from "./submissions";
import { takeAll, utcDayOf, type Limit } from "./ratelimit";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { inspectTlsProof } from "../../../packages/protocol/src/tls-proof";
import { verifyNostrEvent } from "./nostr-verify";
import { FOLLOW_SET_MEMBER_CAP, type FollowEvent } from "./follow-sets";

export const SWARM_FRESH_S = 30 * 86400;
export const EXPLICIT_TRUST_CAP = 10;
export const SITE_RECORD_IN_CHUNK = 90;
export const TRUST_CHECK_LIMITS = { perIpPerHour: 120, perCoordPerHour: 60, globalPerDay: 5000 } as const;

const HEX64 = /^[0-9a-f]{64}$/;

export interface SwarmObject {
  trust_source: string | null;
  selected_author: string | null;
  source: "swarm" | "floppykit-fallback" | null;
  trusted_authors_seen: number;
  conflict_detected: boolean;
  conflicting_fields: string[];
  compared_authors: { pubkey: string; created_at: number; ts: number | null }[];
  floppykit_baseline_ts: number | null;
  selected_author_ts: number | null;
  selected_author_created_at: number | null;
  baseline_age_skew_s: number | null;
  freshness_window_s: number;
  tls_proof_verified: false;
  tls_proof?: ReturnType<typeof inspectTlsProof> & { note: "unverified_by_worker" };
}

export type TrustQuery =
  | { kind: "coordinate"; owner: string; d: string; trust_source: string }
  | { kind: "explicit"; pubkeys: string[]; trust_source: "explicit-pubkeys" };

export function parseFallback(raw: string | null): { ok: true; fallback: 0 | 1 } | { ok: false; message: string } {
  if (raw === null) return { ok: true, fallback: 1 };
  if (raw === "1") return { ok: true, fallback: 1 };
  if (raw === "0") return { ok: true, fallback: 0 };
  return { ok: false, message: "fallback must be 0 or 1" };
}

export function parseTrustQuery(raw: string | null): { ok: true; trust: TrustQuery | null } | { ok: false; message: string } {
  if (raw === null) return { ok: true, trust: null };
  const s = raw.trim();
  if (!s) return { ok: false, message: "trust must be 30000:<64-hex>:<d> or up to 10 pubkeys" };
  if (s.startsWith("30000:")) {
    const coord = parseNip51Coordinate(s);
    if (!coord) return { ok: false, message: "trust coordinate must be 30000:<64-hex-pubkey>:<d>" };
    return { ok: true, trust: { kind: "coordinate", owner: coord.pubkey, d: coord.d, trust_source: coord.raw } };
  }
  const tokens = s.split(",").map((x) => x.trim()).filter(Boolean);
  if (!tokens.length || tokens.length > EXPLICIT_TRUST_CAP) {
    return { ok: false, message: "trust accepts 1 to 10 comma-separated pubkeys" };
  }
  const pubkeys: string[] = [];
  for (const token of tokens) {
    const pk = token.startsWith("npub1") ? npubToHex(token) : token.toLowerCase();
    if (!pk || !HEX64.test(pk)) return { ok: false, message: "trust pubkeys must be 64-hex or npub1" };
    const norm = pk.toLowerCase();
    if (!pubkeys.includes(norm)) pubkeys.push(norm);
  }
  if (!pubkeys.length) return { ok: false, message: "trust accepts 1 to 10 comma-separated pubkeys" };
  return { ok: true, trust: { kind: "explicit", pubkeys, trust_source: "explicit-pubkeys" } };
}

export function trustCheckLimitKeys(ipBucket: string, coord: string, nowS: number): Limit[] {
  const hour = Math.floor(nowS / 3600);
  const day = utcDayOf(nowS * 1000);
  const digest = bytesToHex(sha256(utf8ToBytes(coord))).slice(0, 24);
  return [
    { k: `trust:ip:${ipBucket}:${hour}`, limit: TRUST_CHECK_LIMITS.perIpPerHour, ttlS: 7200 },
    { k: `trust:coord:${digest}:${hour}`, limit: TRUST_CHECK_LIMITS.perCoordPerHour, ttlS: 7200 },
    { k: `trust:g:${day}`, limit: TRUST_CHECK_LIMITS.globalPerDay, ttlS: 2 * 86400 },
  ];
}

export async function takeTrustCheck(
  db: D1Database | undefined,
  ctx: { salt: string; ip: string | null; coord: string; nowS?: number; productionSaltMissing?: boolean },
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  if (ctx.productionSaltMissing) return { ok: false, status: 503, message: "rate-limit salt (SUBMIT_SALT) not configured" };
  if (!db) return { ok: false, status: 503, message: "storage unavailable" };
  const nowS = ctx.nowS ?? Math.floor(Date.now() / 1000);
  const bucket = ipHash(ctx.ip, ctx.salt, nowS * 1000) ?? "noip";
  try {
    const hit = await takeAll(db, trustCheckLimitKeys(bucket, ctx.coord, nowS), nowS);
    if (hit) return { ok: false, status: 429, message: "trust check rate limited" };
  } catch {
    return { ok: false, status: 503, message: "rate limit storage unavailable" };
  }
  return { ok: true };
}

interface ParsedRecord {
  id: string;
  pubkey: string;
  created_at: number;
  d: string;
  content: Record<string, unknown> | null;
  tags: string[][];
  fresh: boolean;
  row: IndexRow | null;
}

function observedTs(createdAt: number, content: Record<string, unknown> | null): number {
  const ts = content && typeof content.ts === "number" && Number.isFinite(content.ts) ? content.ts : createdAt;
  return ts;
}

function freshEnough(createdAt: number, content: Record<string, unknown> | null, nowS: number): boolean {
  const ts = observedTs(createdAt, content);
  return ts >= nowS - SWARM_FRESH_S && ts <= nowS + 600 && createdAt <= nowS + 600;
}

function indexRowFromContent(content: Record<string, unknown>): IndexRow | null {
  const n = normalize(content, "swarm", Math.floor(Date.now() / 1000));
  if (!n.ok) return null;
  const r = n.row;
  return {
    idx: 0,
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
  };
}

function parseStoredEvent(rawJson: string, fallbackPubkey: string, fallbackCreated: number, fallbackId: string): ParsedRecord | null {
  let ev: { id?: string; pubkey?: string; created_at?: number; content?: unknown; tags?: unknown };
  try { ev = JSON.parse(rawJson) as typeof ev; } catch { return null; }
  const pubkey = (typeof ev.pubkey === "string" ? ev.pubkey : fallbackPubkey).toLowerCase();
  const id = typeof ev.id === "string" ? ev.id.toLowerCase() : fallbackId.toLowerCase();
  const created_at = typeof ev.created_at === "number" ? ev.created_at : fallbackCreated;
  const tags = Array.isArray(ev.tags) ? ev.tags.filter((t): t is string[] => Array.isArray(t) && t.every((x) => typeof x === "string")) : [];
  const dTag = tags.find((t) => t[0] === "d")?.[1]?.trim().toLowerCase() ?? "";
  let content: Record<string, unknown> | null = null;
  if (typeof ev.content === "string") {
    try {
      const c = JSON.parse(ev.content) as unknown;
      if (c && typeof c === "object" && !Array.isArray(c)) content = c as Record<string, unknown>;
    } catch { content = null; }
  } else if (ev.content && typeof ev.content === "object" && !Array.isArray(ev.content)) {
    content = ev.content as Record<string, unknown>;
  }
  const d = (typeof content?.d === "string" ? content.d.trim().toLowerCase() : dTag) || dTag;
  const row = content ? indexRowFromContent(content) : null;
  return { id, pubkey, created_at, d, content, tags, fresh: false, row };
}

function bolt11Fact(raw: Record<string, unknown> | null): boolean | null {
  if (!raw) return null;
  const v = raw.bolt11_no_browser;
  if (typeof v === "boolean") return v;
  if (v && typeof v === "object" && typeof (v as { verified?: unknown }).verified === "boolean") return (v as { verified: boolean }).verified;
  return null;
}

function conflictsOf(records: ParsedRecord[]): { fields: string[]; compared: SwarmObject["compared_authors"] } {
  const usable = records.filter((r) => r.content && r.row);
  const compared = usable.map((r) => ({
    pubkey: r.pubkey,
    created_at: r.created_at,
    ts: r.content && typeof r.content.ts === "number" ? r.content.ts : null,
  }));
  const fields: string[] = [];
  const differ = (name: string, values: (string | boolean | null)[]) => {
    const definite = values.filter((v) => v !== null);
    if (new Set(definite.map((v) => String(v))).size > 1) fields.push(name);
  };
  differ("status", usable.map((r) => (typeof r.content?.status === "string" ? r.content.status : null)));
  differ("guest", usable.map((r) => (r.content?.guest === true || r.content?.guest === false ? r.content.guest : null)));
  differ("first_blocker", usable.map((r) => (r.content ? firstBlockerKind(r.content) : null)));
  differ("bolt11_no_browser", usable.map((r) => bolt11Fact(r.content)));
  const cos = usable.map((r) => (typeof r.content?.co === "number" && Number.isFinite(r.content.co) ? r.content.co : null)).filter((n): n is number => n !== null);
  if (cos.length >= 2 && Math.max(...cos) - Math.min(...cos) >= 2) fields.push("co");
  return { fields, compared };
}

async function loadMembers(db: D1Database, trust: TrustQuery, nowS: number): Promise<{ pubkeys: string[]; warning?: string }> {
  if (trust.kind === "explicit") return { pubkeys: trust.pubkeys };
  let row: { raw_json: string } | null;
  try {
    row = await db.prepare(`SELECT raw_json FROM follow_sets WHERE pubkey = ? AND d = ? AND ${visibleSql("follow_sets")}`)
      .bind(trust.owner, trust.d).first<{ raw_json: string }>();
  } catch {
    throw new Error("follow_sets unavailable");
  }
  if (!row) return { pubkeys: [] };
  let ev: FollowEvent;
  try { ev = JSON.parse(row.raw_json) as FollowEvent; } catch { return { pubkeys: [], warning: "stored follow set is not JSON" }; }
  const sig = verifyNostrEvent(ev, NOSTR_KIND_FOLLOW_SET);
  if (!sig.ok) return { pubkeys: [], warning: "stored follow set failed verification" };
  if (ev.created_at > nowS + 600) return { pubkeys: [], warning: "stored follow set is future-dated" };
  const winner = selectBestFollowSetEvent([ev as FollowSetCandidate], trust.owner, trust.d);
  if (!winner) return { pubkeys: [], warning: "stored follow set does not match the coordinate" };
  return { pubkeys: extractFollowSetPubkeys(winner, FOLLOW_SET_MEMBER_CAP) };
}

async function loadSiteRecords(db: D1Database, domain: string, pubkeys: string[]): Promise<{ pubkey: string; id: string; created_at: number; raw_json: string }[]> {
  const out: { pubkey: string; id: string; created_at: number; raw_json: string }[] = [];
  for (let i = 0; i < pubkeys.length; i += SITE_RECORD_IN_CHUNK) {
    const chunk = pubkeys.slice(i, i + SITE_RECORD_IN_CHUNK);
    const ph = chunk.map(() => "?").join(",");
    const q = await db.prepare(
      `SELECT pubkey, id, created_at, raw_json FROM site_records WHERE d = ? AND pubkey IN (${ph}) AND ${visibleSql("site_records")}`,
    ).bind(domain, ...chunk).all<{ pubkey: string; id: string; created_at: number; raw_json: string }>();
    for (const r of q.results ?? []) out.push(r);
  }
  return out;
}

export function snapWithSwarmRow(snap: Snapshot, row: IndexRow): Snapshot {
  const bare = row.d.startsWith("www.") ? row.d.slice(4) : row.d;
  const drop = new Set([row.d, bare, `www.${bare}`]);
  const rows = snap.rows.filter((r) => !drop.has(r.d));
  rows.push({ ...row, idx: rows.length });
  return { ...snap, rows };
}

export function notInSwarmBody(domain: string, swarm: SwarmObject): Record<string, unknown> {
  return {
    domain,
    verdict: "not-in-swarm",
    message: "no trusted swarm crawler has a fresh record for this domain",
    live_crawl: false,
    agent_readiness: unknownReadiness(),
    swarm,
  };
}

export async function resolveSwarm(
  db: D1Database | undefined,
  snap: Snapshot,
  input: string,
  trust: TrustQuery | null,
  fallback: 0 | 1,
  floppykit: string | null,
  nowS = Math.floor(Date.now() / 1000),
): Promise<{ ok: true; mode: "swarm"; row: IndexRow; swarm: SwarmObject } | { ok: true; mode: "fallback" | "not-in-swarm"; swarm: SwarmObject; body?: Record<string, unknown> } | { ok: false; status: number; message: string }> {
  const domain = normalizeDomainInput(input);
  if (!domain) return { ok: false, status: 400, message: "domain must be a hostname like example.com" };
  const baseline = snap.rows.find((r) => r.d === domain || r.d === `www.${domain}` || (domain.startsWith("www.") && r.d === domain.slice(4))) ?? null;
  const queryD = baseline?.d ?? domain;
  const ageFields = (source: SwarmObject["source"], selectedTs: number | null, selectedCreated: number | null): Pick<SwarmObject, "selected_author_ts" | "selected_author_created_at" | "baseline_age_skew_s"> => {
    const baselineTs = baseline?.ts ?? null;
    if (source === "swarm") {
      return {
        selected_author_ts: selectedTs,
        selected_author_created_at: selectedCreated,
        baseline_age_skew_s: selectedTs !== null && baselineTs !== null ? selectedTs - baselineTs : null,
      };
    }
    if (source === "floppykit-fallback") {
      return {
        selected_author_ts: baselineTs,
        selected_author_created_at: null,
        baseline_age_skew_s: baselineTs !== null ? 0 : null,
      };
    }
    return { selected_author_ts: null, selected_author_created_at: null, baseline_age_skew_s: null };
  };
  const baseSwarm = (partial: Partial<SwarmObject>): SwarmObject => ({
    trust_source: trust?.trust_source ?? null,
    selected_author: null,
    source: null,
    trusted_authors_seen: 0,
    conflict_detected: false,
    conflicting_fields: [],
    compared_authors: [],
    floppykit_baseline_ts: baseline?.ts ?? null,
    selected_author_ts: null,
    selected_author_created_at: null,
    baseline_age_skew_s: null,
    freshness_window_s: SWARM_FRESH_S,
    tls_proof_verified: false,
    ...partial,
  });
  if (!trust) {
    if (fallback === 0) {
      const swarm = baseSwarm({ source: null });
      return { ok: true, mode: "not-in-swarm", swarm, body: notInSwarmBody(domain, swarm) };
    }
    return { ok: true, mode: "fallback", swarm: baseSwarm({ source: "floppykit-fallback", selected_author: floppykit || DEFAULT_CRAWLER_PUBKEY_HEX, ...ageFields("floppykit-fallback", null, null) }) };
  }
  if (!db) return { ok: false, status: 503, message: "storage unavailable" };
  let pubkeys: string[];
  try {
    pubkeys = (await loadMembers(db, trust, nowS)).pubkeys;
  } catch {
    return { ok: false, status: 503, message: "follow set storage unavailable" };
  }
  let stored: { pubkey: string; id: string; created_at: number; raw_json: string }[] = [];
  if (pubkeys.length) {
    try { stored = await loadSiteRecords(db, queryD, pubkeys); }
    catch { return { ok: false, status: 503, message: "record storage unavailable" }; }
  }
  const parsed: ParsedRecord[] = [];
  for (const row of stored) {
    const p = parseStoredEvent(row.raw_json, row.pubkey, row.created_at, row.id);
    if (!p || p.d !== queryD && p.d !== domain) continue;
    const sameDomain = p.row?.d === queryD || p.row?.d === domain || p.d === queryD || p.d === domain;
    p.fresh = !!(p.content && p.row && sameDomain && freshEnough(p.created_at, p.content, nowS));
    if (p.row && sameDomain) p.d = p.row.d;
    parsed.push(p);
  }
  const { fields, compared } = conflictsOf(parsed);
  const eligible = parsed.filter((p) => p.fresh && p.row);
  // Trusted list alone. FloppyKit is not unioned in, or a sybil at index 0 would outrank the operator.
  const winners = selectBestCrawlEvents(eligible, pubkeys);
  const winner = winners.get(queryD) ?? winners.get(domain) ?? winners.values().next().value;
  const swarmBase = baseSwarm({
    trusted_authors_seen: new Set(stored.map((r) => r.pubkey.toLowerCase())).size,
    conflict_detected: fields.length > 0,
    conflicting_fields: fields,
    compared_authors: compared,
  });
  if (!winner || !winner.row) {
    if (fallback === 0) {
      const swarm = { ...swarmBase, source: null, selected_author: null };
      return { ok: true, mode: "not-in-swarm", swarm, body: notInSwarmBody(domain, swarm) };
    }
    return { ok: true, mode: "fallback", swarm: { ...swarmBase, source: "floppykit-fallback", selected_author: floppykit || DEFAULT_CRAWLER_PUBKEY_HEX, ...ageFields("floppykit-fallback", null, null) } };
  }
  const proof = inspectTlsProof(winner.tags, 31420);
  const selectedTs = winner.content && typeof winner.content.ts === "number" && Number.isFinite(winner.content.ts) ? winner.content.ts : null;
  const swarm: SwarmObject = {
    ...swarmBase,
    selected_author: winner.pubkey.toLowerCase(),
    source: "swarm",
    ...ageFields("swarm", selectedTs, winner.created_at),
    tls_proof_verified: false,
    ...(proof.present ? { tls_proof: { ...proof, tls_proof_verified: false as const, note: "unverified_by_worker" as const } } : {}),
  };
  return { ok: true, mode: "swarm", row: winner.row, swarm };
}
