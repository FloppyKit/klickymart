import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_CRAWL_RECORD,
  NOSTR_KIND_DOMAIN_CLAIM,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_MERCHANT_OFFERS,
  NOSTR_KIND_NEED,
  NOSTR_KIND_OFFER,
  NOSTR_KIND_STALL,
  NOSTR_KIND_STORE_SUGGESTION,
  parseCrawlRecordEvent,
  parseDomainClaimEvent,
  parseStallEvent,
  parseStallOfferEvent,
  parseStoreSuggestionEvent,
  verifyNostrEvent,
  type NostrEvent,
  type ParsedStall,
  type ParsedStallOffer,
} from "@klickymart/protocol";
import {
  DEFAULT_CRAWLER_PUBKEY_HEX,
  NOSTR_KIND_FOLLOW_SET,
  extractFollowSetPubkeys,
  isNewerReplaceable,
  mergeTrustedCrawlers,
  normalize,
  parseNip51Coordinate,
  parseTrustedCrawlers,
  rowsToSnapshot,
  selectBestCrawlEvents,
  selectBestFollowSetEvent,
  type Nip51Coordinate,
  type RecordRow,
  type Snapshot,
} from "@klickymart/core";

const ALLOWED_KINDS = new Set<number>([
  NOSTR_KIND_CRAWL_RECORD,
  NOSTR_KIND_STALL,
  NOSTR_KIND_OFFER,
  NOSTR_KIND_MERCHANT_OFFERS,
  NOSTR_KIND_NEED,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_STORE_SUGGESTION,
  NOSTR_KIND_DOMAIN_CLAIM,
]);

const REPLACEABLE_MIN = 30000;
const REPLACEABLE_MAX = 39999;

/** Matches Worker follow-sets.ts. Merged base+list sets never exceed this. */
export const FOLLOW_SET_MEMBER_CAP = 90;
const MAX_PERSISTED_FOLLOW_SET_CHARS = 65536;
const FOLLOW_SET_FUTURE_SKEW_S = 600;

export interface IngestResult {
  accepted: boolean;
  reason?: string;
}

export interface CommunityStoreOptions {
  dbPath: string;
  trustedCrawlers?: readonly string[];
  /** Optional NIP-51 kind-30000 coordinate (`30000:<owner-hex>:<d-tag>`). */
  trustedCrawlersList?: string | null;
  acceptLegacyNamespace?: boolean;
}

interface StoredEventRow {
  id: string;
  kind: number;
  pubkey: string;
  created_at: number;
  d_tag: string;
  content: string;
  raw_event_json: string;
  source: string;
  ingested_at: number;
}

function dTagOf(ev: NostrEvent): string {
  const t = ev.tags.find((x) => Array.isArray(x) && x[0] === "d" && typeof x[1] === "string");
  return t ? t[1]! : "";
}

export class CommunityStore {
  readonly db: DatabaseSync;
  readonly baseTrustedCrawlers: string[];
  readonly trustedCrawlersList: Nip51Coordinate | null;
  trustedCrawlers: string[];
  trustedSet: Set<string>;
  readonly acceptLegacyNamespace: boolean;
  private cachedSnapshot: Snapshot | null = null;
  private snapshotVersion = 0;

  constructor(opts: CommunityStoreOptions) {
    this.db = new DatabaseSync(opts.dbPath);
    if (opts.trustedCrawlersList && opts.trustedCrawlersList.trim()) {
      const coord = parseNip51Coordinate(opts.trustedCrawlersList);
      if (!coord) throw new Error(`invalid KM_TRUSTED_CRAWLERS_LIST coordinate: ${opts.trustedCrawlersList}`);
      this.trustedCrawlersList = coord;
    } else {
      this.trustedCrawlersList = null;
    }
    this.baseTrustedCrawlers = (opts.trustedCrawlers?.length
      ? parseTrustedCrawlers(opts.trustedCrawlers.join(","), false)
      : []).slice(0, FOLLOW_SET_MEMBER_CAP);
    this.trustedCrawlers = this.baseTrustedCrawlers.length
      ? [...this.baseTrustedCrawlers]
      : [DEFAULT_CRAWLER_PUBKEY_HEX];
    this.trustedSet = new Set(this.trustedCrawlers);
    this.acceptLegacyNamespace = opts.acceptLegacyNamespace !== false;

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        kind INTEGER NOT NULL,
        pubkey TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        d_tag TEXT NOT NULL DEFAULT "",
        tags_json TEXT NOT NULL,
        content TEXT NOT NULL,
        raw_event_json TEXT NOT NULL,
        source TEXT NOT NULL,
        ingested_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_addr ON events (kind, pubkey, d_tag);
      CREATE INDEX IF NOT EXISTS idx_events_kind_ts ON events (kind, created_at DESC, id ASC);
      CREATE TABLE IF NOT EXISTS sync_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    if (this.trustedCrawlersList) this.loadPersistedFollowSet();
  }

  /** Hydrate trusted crawlers from a re-verified sync_meta follow-set before any snapshot or ingest. */
  private loadPersistedFollowSet(): void {
    const persisted = this.readValidPersistedFollowSet(Math.floor(Date.now() / 1000));
    if (!persisted) return;
    const merged = mergeTrustedCrawlers(this.baseTrustedCrawlers, persisted.pubkeys, FOLLOW_SET_MEMBER_CAP);
    this.trustedCrawlers = merged;
    this.trustedSet = new Set(merged);
  }

  /**
   * Fail closed on oversized, corrupt, unsigned, future-skewed, wrong-coordinate, or empty lists.
   * Shared by startup hydration and anti-rollback in applyTrustedCrawlerList.
   */
  private readValidPersistedFollowSet(nowSec: number): { event: NostrEvent; pubkeys: string[] } | null {
    const coord = this.trustedCrawlersList;
    if (!coord) return null;
    const raw = this.getMeta("trusted_crawlers_list_event");
    if (raw === null || raw.length > MAX_PERSISTED_FOLLOW_SET_CHARS) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const v = verifyNostrEvent(parsed, NOSTR_KIND_FOLLOW_SET);
    if (!v.ok) return null;
    const ev = parsed as NostrEvent;
    if (typeof ev.created_at !== "number" || ev.created_at > nowSec + FOLLOW_SET_FUTURE_SKEW_S) return null;
    const winner = selectBestFollowSetEvent([ev], coord.pubkey, coord.d);
    if (!winner) return null;
    const pubkeys = extractFollowSetPubkeys(winner, FOLLOW_SET_MEMBER_CAP);
    if (!pubkeys.length) return null;
    return { event: winner, pubkeys };
  }

  /**
   * Apply verified NIP-51 kind-30000 follow-set candidates for `trustedCrawlersList`.
   * Rejects bad signatures, future-skewed timestamps (>600s), and wrong authors/d-tags.
   */
  applyTrustedCrawlerList(
    rawEvents: readonly unknown[],
    nowSec = Math.floor(Date.now() / 1000),
  ): { applied: boolean; count: number; eventId?: string } {
    const coord = this.trustedCrawlersList;
    if (!coord) return { applied: false, count: this.trustedCrawlers.length };
    const verified: NostrEvent[] = [];
    for (const raw of rawEvents) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const v = verifyNostrEvent(raw, NOSTR_KIND_FOLLOW_SET);
      if (!v.ok) continue;
      const ev = raw as NostrEvent;
      if (ev.created_at > nowSec + 600) continue;
      verified.push(ev);
    }
    const incomingWinner = selectBestFollowSetEvent(verified, coord.pubkey, coord.d);
    if (!incomingWinner) return { applied: false, count: this.trustedCrawlers.length };
    const fromList = extractFollowSetPubkeys(incomingWinner, FOLLOW_SET_MEMBER_CAP);
    if (!fromList.length) return { applied: false, count: this.trustedCrawlers.length };
    const persisted = this.readValidPersistedFollowSet(nowSec);
    if (persisted && !isNewerReplaceable(incomingWinner, persisted.event)) {
      return { applied: false, count: this.trustedCrawlers.length, eventId: persisted.event.id };
    }
    const merged = mergeTrustedCrawlers(this.baseTrustedCrawlers, fromList, FOLLOW_SET_MEMBER_CAP);
    this.db.exec("BEGIN");
    try {
      this.setMeta("trusted_crawlers_list_event", JSON.stringify(incomingWinner));
      this.setMeta("trusted_crawlers_list_coord", coord.raw);
      this.setMeta("trusted_crawlers_list_id", incomingWinner.id);
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
    const changed = merged.length !== this.trustedCrawlers.length || merged.some((pk, i) => pk !== this.trustedCrawlers[i]);
    this.trustedCrawlers = merged;
    this.trustedSet = new Set(merged);
    if (changed) {
      this.cachedSnapshot = null;
      this.snapshotVersion++;
    }
    return { applied: true, count: merged.length, eventId: incomingWinner.id };
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM sync_meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /**
   * Fail-closed event ingestion:
   * - Verifies event id + BIP-340 Schnorr signature via @klickymart/protocol.
   * - Enforces trustedCrawlers allowlist on kind 31420 (Sybil defense).
   * - Validates kind-specific schemas via @klickymart/protocol.
   * - Enforces NIP-01 addressable replaceable tie-breaking (highest created_at, lowest id).
   */
  ingestEvent(raw: unknown, source: string, nowSec = Math.floor(Date.now() / 1000)): IngestResult {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { accepted: false, reason: "not_an_object" };
    }
    const kind = (raw as { kind?: unknown }).kind;
    if (typeof kind !== "number" || !ALLOWED_KINDS.has(kind)) {
      return { accepted: false, reason: "unsupported_kind" };
    }

    const v = verifyNostrEvent(raw, kind);
    if (!v.ok) return { accepted: false, reason: `bad_sig:${v.reason}` };
    const ev = raw as NostrEvent;
    const pk = ev.pubkey.toLowerCase();
    const id = ev.id.toLowerCase();
    let dTag = dTagOf(ev);

    if (kind === NOSTR_KIND_CRAWL_RECORD) {
      if (!this.trustedSet.has(pk)) {
        return { accepted: false, reason: "untrusted_crawler" };
      }
      const parsed = parseCrawlRecordEvent(ev, { acceptLegacyNamespace: this.acceptLegacyNamespace });
      if (!parsed.ok) return { accepted: false, reason: `crawl_invalid:${parsed.code}` };
      const norm = normalize(parsed.value.record, source, nowSec);
      if (!norm.ok) return { accepted: false, reason: `normalize_failed:${norm.reason}` };
      dTag = parsed.value.domain;
    } else if (kind === NOSTR_KIND_STALL) {
      const parsed = parseStallEvent(ev);
      if (!parsed.ok) return { accepted: false, reason: `stall_invalid:${parsed.code}` };
      dTag = parsed.value.d;
    } else if (kind === NOSTR_KIND_OFFER) {
      const parsed = parseStallOfferEvent(ev);
      if (!parsed.ok) return { accepted: false, reason: `offer_invalid:${parsed.code}` };
      dTag = parsed.value.d;
    } else if (kind === NOSTR_KIND_STORE_SUGGESTION) {
      const parsed = parseStoreSuggestionEvent(ev);
      if (!parsed.ok) return { accepted: false, reason: `suggestion_invalid:${parsed.code}` };
    } else if (kind === NOSTR_KIND_DOMAIN_CLAIM) {
      const parsed = parseDomainClaimEvent(ev);
      if (!parsed.ok) return { accepted: false, reason: `claim_invalid:${parsed.code}` };
    }

    const existingById = this.db.prepare("SELECT id FROM events WHERE id = ?").get(id) as { id: string } | undefined;
    if (existingById) return { accepted: false, reason: "duplicate" };

    if (kind >= REPLACEABLE_MIN && kind <= REPLACEABLE_MAX) {
      const prev = this.db
        .prepare("SELECT id, created_at FROM events WHERE kind = ? AND pubkey = ? AND d_tag = ?")
        .get(kind, pk, dTag) as { id: string; created_at: number } | undefined;
      if (prev) {
        if (!isNewerReplaceable({ id, created_at: ev.created_at }, prev)) {
          return { accepted: false, reason: "superseded" };
        }
        this.db.prepare("DELETE FROM events WHERE kind = ? AND pubkey = ? AND d_tag = ?").run(kind, pk, dTag);
      }
    }

    this.db
      .prepare(
        `INSERT INTO events (id, kind, pubkey, created_at, d_tag, tags_json, content, raw_event_json, source, ingested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, kind, pk, ev.created_at, dTag, JSON.stringify(ev.tags), ev.content, JSON.stringify(ev), source, nowSec);

    if (kind === NOSTR_KIND_CRAWL_RECORD) {
      this.cachedSnapshot = null;
      this.snapshotVersion++;
    }
    return { accepted: true };
  }

  /** Ingest a batch of raw events inside one SQLite transaction. */
  ingestBatch(rawEvents: readonly unknown[], source: string, nowSec = Math.floor(Date.now() / 1000)): { accepted: number; rejected: number } {
    let accepted = 0;
    let rejected = 0;
    if (!rawEvents.length) return { accepted, rejected };
    this.db.exec("BEGIN");
    try {
      for (const raw of rawEvents) {
        const r = this.ingestEvent(raw, source, nowSec);
        if (r.accepted) accepted++;
        else rejected++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
    return { accepted, rejected };
  }

  /** Load an NDJSON file of signed Nostr events through full verification. */
  loadNdjsonFile(filePath: string, sourceLabel = `seed:${filePath}`): { total: number; accepted: number; rejected: number } {
    const raw = readFileSync(filePath, "utf8");
    let total = 0;
    let accepted = 0;
    let rejected = 0;
    this.db.exec("BEGIN");
    try {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        total++;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          rejected++;
          continue;
        }
        const r = this.ingestEvent(parsed, sourceLabel);
        if (r.accepted) accepted++;
        else rejected++;
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { total, accepted, rejected };
  }

  private getWinningCrawlRows(): StoredEventRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, kind, pubkey, created_at, d_tag, content, raw_event_json, source, ingested_at
         FROM events WHERE kind = ?`,
      )
      .all(NOSTR_KIND_CRAWL_RECORD) as unknown as StoredEventRow[];

    const candidates = rows.map((r) => ({ ...r, d: r.d_tag }));
    const winners = selectBestCrawlEvents(candidates, this.trustedCrawlers);
    return [...winners.values()].sort((a, b) => a.d_tag.localeCompare(b.d_tag));
  }

  getSnapshot(): Snapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot;
    const winners = this.getWinningCrawlRows();
    const recordRows: RecordRow[] = [];
    for (const w of winners) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(w.content) as Record<string, unknown>;
      } catch {
        continue;
      }
      const norm = normalize(parsed, w.source, w.ingested_at);
      if (!norm.ok) continue;
      norm.row.event_id = w.id;
      norm.row.pubkey = w.pubkey;
      recordRows.push(norm.row);
    }
    const snap = rowsToSnapshot(recordRows, `community-v${this.snapshotVersion}`, "sqlite");
    this.cachedSnapshot = snap;
    return snap;
  }

  exportCrawlEventsNdjson(): string {
    const winners = this.getWinningCrawlRows();
    return winners.map((w) => w.raw_event_json).join("\n") + (winners.length ? "\n" : "");
  }

  eventCountsByKind(): Record<string, number> {
    const rows = this.db
      .prepare("SELECT kind, COUNT(*) AS n FROM events GROUP BY kind ORDER BY kind ASC")
      .all() as unknown as { kind: number; n: number }[];
    const out: Record<string, number> = {};
    for (const r of rows) out[String(r.kind)] = Number(r.n);
    return out;
  }

  /** Verified 30420 stalls ordered newest-first (no score; area is filter-only). */
  listStalls(opts: { country?: string; metro?: string; limit?: number } = {}): ParsedStall[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const country = opts.country?.trim().toUpperCase() || null;
    const metro = opts.metro?.trim().toLowerCase() || null;
    const rows = this.db
      .prepare("SELECT raw_event_json FROM events WHERE kind = ? ORDER BY created_at DESC, id ASC")
      .all(NOSTR_KIND_STALL) as unknown as { raw_event_json: string }[];
    const out: ParsedStall[] = [];
    for (const r of rows) {
      let ev: unknown;
      try {
        ev = JSON.parse(r.raw_event_json);
      } catch {
        continue;
      }
      const p = parseStallEvent(ev);
      if (!p.ok) continue;
      if (country && p.value.country?.toUpperCase() !== country) continue;
      if (metro && p.value.metro?.toLowerCase() !== metro) continue;
      out.push(p.value);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Verified 30421 stall offers ordered newest-first (no score; category/tag are filter-only). */
  listOffers(opts: { category?: string; tag?: string; limit?: number } = {}): ParsedStallOffer[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const category = opts.category?.trim().toLowerCase() || null;
    const tag = opts.tag?.trim().toLowerCase() || null;
    const rows = this.db
      .prepare("SELECT raw_event_json FROM events WHERE kind = ? ORDER BY created_at DESC, id ASC")
      .all(NOSTR_KIND_OFFER) as unknown as { raw_event_json: string }[];
    const out: ParsedStallOffer[] = [];
    for (const r of rows) {
      let ev: unknown;
      try {
        ev = JSON.parse(r.raw_event_json);
      } catch {
        continue;
      }
      const p = parseStallOfferEvent(ev);
      if (!p.ok) continue;
      if (category && p.value.category?.toLowerCase() !== category) continue;
      if (tag && !p.value.tags.some((t) => t.toLowerCase() === tag)) continue;
      out.push(p.value);
      if (out.length >= limit) break;
    }
    return out;
  }
}
