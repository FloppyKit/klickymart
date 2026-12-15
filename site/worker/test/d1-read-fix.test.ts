import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { clearVisitsTodayCache, recordAgentVisit, visitsToday } from "../src/agent-visits";
import { CACHE_TTLS } from "../src/edge-cache";
import { KEY_FIRST_SEEN_CHUNK } from "../src/key-age";
import { clearTierCache, computeTrustTiers, SEEN_RULE, submitterRep } from "../src/submissions";
import { meteredDb } from "./helpers/d1-meter";

/** GO-KM-D1-READ-FIX: firstSeen follows note authors, bulk tier inputs are cached per database, and the ingest
 * lookups that full-scanned tombstones and site_records use the 0033 indexes. */
const DAY = 86400;
const hex = (n: number) => n.toString(16).padStart(64, "0");
const firstSeenSql = (sql: string) => sql.includes("MIN(first_seen)") || sql.includes("MIN(received_day)");

async function insertUnrelated(start: number, n: number): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < n; i++) {
    stmts.push(env.DB.prepare("INSERT INTO nostr_events (id,kind,pubkey,created_at,d,raw_json,first_seen,relays) VALUES (?,?,?,?,?,?,?,?)")
      .bind(hex(0x510000 + start + i), 1, hex(0x610000 + start + i), 1_700_000_000, null, "{}", 1_700_000_000 - i, "t"));
  }
  for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
}

describe("GO-KM-D1-READ-FIX computeTrustTiers", () => {
  it("a domain with 0 visit notes does not scan nostr_events for firstSeen", async () => {
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM experiences WHERE kind = 422 AND basis = 'visit'").first<{ n: number }>();
    expect(before?.n ?? 0).toBe(0);
    await insertUnrelated(0, 220);
    clearTierCache();
    const m = meteredDb(env.DB);
    m.reset();
    const t = (await computeTrustTiers(m.db, ["zero-notes.example.net"], () => null, Date.now(), { noCache: true })).get("zero-notes.example.net")!;
    expect(t.trust_tier).toBe("unverified");
    expect(t.seen.basis_notes).toBe(0);
    expect(m.statements().some(firstSeenSql)).toBe(false);
    const rows = m.rowsRead();
    expect(rows).toBeLessThan(80);
    await insertUnrelated(220, 220);
    m.reset();
    await computeTrustTiers(m.db, ["zero-notes-2.example.net"], () => null, Date.now(), { noCache: true });
    expect(m.statements().some(firstSeenSql)).toBe(false);
    expect(m.rowsRead()).toBe(rows);
  });

  it("two visit-note authors keep seen, key-age and sybil results while the other nostr rows stay unread", async () => {
    const unrelated = 220;
    await insertUnrelated(10_000, unrelated);
    const nowMs = Date.now();
    const nowS = Math.floor(nowMs / 1000);
    const domain = "d1-read-fix.example.net";
    const submitter = hex(0x71);
    const oldKey = hex(0x72);
    const sybilKey = hex(0x73);
    const subAt = nowS - 2 * DAY;
    await env.DB.prepare("INSERT INTO store_submissions (id,domain,input_host,category,note,evidence_url,via,submitter_kind,submitter,ip_hash,event_id,status,reason,flags_json,review,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind("sub-d1-read", domain, domain, null, "", null, "post", "npub", submitter, null, null, "queued", null, "[]", 0, subAt).run();
    const visit = async (pubkey: string, n: number) => {
      const id = hex(0x810000 + n);
      await env.DB.prepare("INSERT INTO experiences (id,kind,d,pubkey,created_at,structured,content,raw_json,source,received_day,basis) VALUES (?,?,?,?,?,1,'','{}','post',?,'visit')")
        .bind(id, 422, domain, pubkey, nowS - DAY, new Date(nowMs).toISOString().slice(0, 10)).run();
    };
    await visit(oldKey, 1);
    await visit(sybilKey, 2);
    // Old key: ingest time is 90 days ago, so it is a real key even though the visit's received_day is today.
    await env.DB.prepare("INSERT INTO nostr_events (id,kind,pubkey,created_at,d,raw_json,first_seen,relays) VALUES (?,?,?,?,?,?,?,?)")
      .bind(hex(0x820001), 0, oldKey, subAt, null, "{}", nowS - 90 * DAY, "t").run();
    // Sybil key: first seen within 24 h of the queued submission, so the note does not count.
    await env.DB.prepare("INSERT INTO nostr_events (id,kind,pubkey,created_at,d,raw_json,first_seen,relays) VALUES (?,?,?,?,?,?,?,?)")
      .bind(hex(0x820002), 0, sybilKey, subAt, null, "{}", subAt + 30, "t").run();
    clearTierCache();
    const m = meteredDb(env.DB);
    m.reset();
    const t = (await computeTrustTiers(m.db, [domain], () => null, nowMs, { noCache: true })).get(domain)!;
    expect(t.src).toBe("community");
    expect(t.trust_tier).toBe("unverified");
    expect(t.seen).toMatchObject({ weighted: 1, keys: 1, real_keys: 1, basis_notes: 2, flagged_notes: 0 });
    const scoped = m.statements().filter(firstSeenSql);
    expect(scoped.length).toBe(2);
    for (const sql of scoped) expect(sql).toContain("pubkey IN (?,?)");
    expect(m.rowsRead()).toBeLessThan(unrelated);
    const rows = m.rowsRead();
    await insertUnrelated(20_000, unrelated);
    m.reset();
    const again = (await computeTrustTiers(m.db, [domain], () => null, nowMs, { noCache: true })).get(domain)!;
    expect(again.seen).toEqual(t.seen);
    expect(again.trust_tier).toBe(t.trust_tier);
    expect(m.rowsRead()).toBe(rows);
  });

  it("chunks firstSeen by KEY_FIRST_SEEN_CHUNK", async () => {
    const n = KEY_FIRST_SEEN_CHUNK + 1;
    const domain = "chunk-notes.example.net";
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < n; i++) {
      stmts.push(env.DB.prepare("INSERT INTO experiences (id,kind,d,pubkey,created_at,structured,content,raw_json,source,received_day,basis) VALUES (?,?,?,?,?,1,'','{}','post',?,'visit')")
        .bind(hex(0x910000 + i), 422, domain, hex(0xa10000 + i), 1_700_000_000, "2024-01-01"));
    }
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
    const authors = Number((await env.DB.prepare("SELECT COUNT(DISTINCT pubkey) AS n FROM experiences WHERE kind = 422 AND basis = 'visit'").first<{ n: number }>())?.n ?? 0);
    expect(authors).toBeGreaterThan(KEY_FIRST_SEEN_CHUNK);
    clearTierCache();
    const m = meteredDb(env.DB);
    m.reset();
    await computeTrustTiers(m.db, [domain], () => null, Date.now(), { noCache: true });
    const ph = (sql: string) => (sql.match(/\?/g) ?? []).length;
    const sizes = m.statements().filter((s) => s.includes("MIN(first_seen)")).map(ph).sort((a, b) => a - b);
    const expected: number[] = [];
    for (let left = authors; left > 0; left -= KEY_FIRST_SEEN_CHUNK) expected.push(Math.min(KEY_FIRST_SEEN_CHUNK, left));
    expect(sizes).toEqual(expected.sort((a, b) => a - b));
  });

  it("reuses the bulk DB cache across domains and bypasses it on clearTierCache or noCache", async () => {
    clearTierCache();
    const now = 1_800_000_000_000;
    const m = meteredDb(env.DB);
    m.reset();
    await computeTrustTiers(m.db, ["a.example.com"], () => null, now);
    const cold = m.queries();
    expect(cold).toBeGreaterThan(0);
    m.reset();
    await computeTrustTiers(m.db, ["b.example.com"], () => null, now + 1_000);
    expect(m.queries()).toBe(0);
    m.reset();
    await computeTrustTiers(m.db, ["c.example.com"], () => null, now + 59_999);
    expect(m.queries()).toBe(0);
    clearTierCache();
    m.reset();
    await computeTrustTiers(m.db, ["b.example.com"], () => null, now + 2_000);
    expect(m.queries()).toBe(cold);
    clearTierCache();
    m.reset();
    await computeTrustTiers(m.db, ["a.example.com"], () => null, now + 3_000, { noCache: true });
    expect(m.queries()).toBe(cold);
    m.reset();
    await computeTrustTiers(m.db, ["b.example.com"], () => null, now + 4_000);
    expect(m.queries()).toBe(cold);
    m.reset();
    await computeTrustTiers(m.db, ["c.example.com"], () => null, now + 4_000 + 1_000);
    expect(m.queries()).toBe(0);
    m.reset();
    await computeTrustTiers(m.db, ["d.example.com"], () => null, now + 4_000 + 60_000);
    expect(m.queries()).toBe(cold);
    clearTierCache();
  });

  it("skipRep ignores a DB cache warmed before the submitter's queued row", async () => {
    const nowMs = Date.now();
    const nowS = Math.floor(nowMs / 1000);
    const domain = "warm-race.example";
    const submitter = hex(0xd1);
    const keyA = hex(0xd2);
    const keyB = hex(0xd3);
    const aged = nowS - 90 * DAY;
    const keys = [submitter, keyA, keyB];
    for (let i = 0; i < keys.length; i++) {
      await env.DB.prepare("INSERT INTO experiences (id,kind,d,pubkey,created_at,structured,content,raw_json,source,received_day,basis) VALUES (?,?,?,?,?,1,'','{}','post',?,'visit')")
        .bind(hex(0xb10000 + i), 422, domain, keys[i], nowS - DAY, new Date(nowMs).toISOString().slice(0, 10)).run();
      await env.DB.prepare("INSERT INTO nostr_events (id,kind,pubkey,created_at,d,raw_json,first_seen,relays) VALUES (?,?,?,?,?,?,?,?)")
        .bind(hex(0xb20000 + i), 0, keys[i], aged, null, "{}", aged, "t").run();
    }
    clearTierCache();
    await computeTrustTiers(env.DB, ["other.example"], () => null, nowMs);
    const subAt = nowS - 2 * DAY;
    await env.DB.prepare("INSERT INTO store_submissions (id,domain,input_host,category,note,evidence_url,via,submitter_kind,submitter,ip_hash,event_id,status,reason,flags_json,review,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind("sub-warm-race", domain, domain, null, "", null, "post", "npub", submitter, null, null, "queued", null, "[]", 0, subAt).run();
    const seen = (await computeTrustTiers(env.DB, [domain], () => null, nowMs, { noCache: true })).get(domain)!;
    expect(seen.trust_tier).toBe("unverified");
    expect(seen.seen.weighted).toBe(2);
    expect(seen.seen.weighted).toBeLessThan(SEEN_RULE.weighted);
    expect(seen.seen).toMatchObject({ keys: 2, real_keys: 2, basis_notes: 3, flagged_notes: 0 });
    const rep = await submitterRep(env.DB, submitter);
    clearTierCache();
    const fresh = await submitterRep(env.DB, submitter);
    expect(rep).toBe(0);
    expect(fresh).toBe(0);
  });
});

describe("GO-KM-D1-READ-FIX indexes, visit cache, edge TTLs", () => {
  it("tombstone counts and site_records deletes use the 0033 indexes", async () => {
    const plan = async (q: string, ...b: unknown[]) => ((await env.DB.prepare(`EXPLAIN QUERY PLAN ${q}`).bind(...b).all<{ detail: string }>()).results ?? []).map((r) => r.detail).join(" | ");
    expect(await plan("SELECT COUNT(DISTINCT deletion_id) AS n FROM tombstones WHERE pubkey = ? AND deleted_at > ?", hex(1), 1)).toContain("i_tombstones_pk_at");
    expect(await plan("DELETE FROM site_records WHERE id = ?", hex(2))).toContain("i_site_records_id");
  });

  it("visitsToday caches for 60s and drops that day when a counted visit is recorded", async () => {
    clearVisitsTodayCache();
    const m = meteredDb(env.DB);
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    m.reset();
    const n1 = await visitsToday(m.db, now);
    expect(m.queries()).toBe(1);
    m.reset();
    expect(await visitsToday(m.db, now + 1_000)).toBe(n1);
    expect(m.queries()).toBe(0);
    await recordAgentVisit(m.db, "/about", "curl/8.0", now);
    m.reset();
    expect(await visitsToday(m.db, now + 2_000)).toBe(n1);
    expect(m.queries()).toBe(0);
    await recordAgentVisit(m.db, "/q", "curl/8.0", now);
    m.reset();
    expect(await visitsToday(m.db, now + 3_000)).toBe(n1 + 1);
    expect(m.queries()).toBe(1);
    m.reset();
    expect(await visitsToday(m.db, now + 3_000 + 60_000)).toBe(n1 + 1);
    expect(m.queries()).toBe(1);
    clearVisitsTodayCache();
    m.reset();
    expect(await visitsToday(m.db, now + 4_000)).toBe(n1 + 1);
    expect(m.queries()).toBe(1);
    clearVisitsTodayCache();
  });

  it("home, alternatives, merchant and records edge TTLs are 300s", () => {
    expect(CACHE_TTLS["/"]).toBe(300);
    expect(CACHE_TTLS["/alternatives"]).toBe(300);
    expect(CACHE_TTLS["/merchant"]).toBe(300);
    expect(CACHE_TTLS["/records"]).toBe(300);
    expect(CACHE_TTLS["/chart"]).toBe(120);
    expect(CACHE_TTLS["/q"]).toBe(60);
    expect(CACHE_TTLS["/check"]).toBe(60);
    expect(CACHE_TTLS["/offers"]).toBe(60);
  });
});
