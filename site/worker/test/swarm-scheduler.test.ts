/** GO-KM-SWARM-3: conflict / slack / spot-check feed. Offline. No live crawl. */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { handleRequest, type Env } from "../src/router";
import { planEdgeCache, setEdgeCacheEnabled } from "../src/edge-cache";
import { nonEmpty } from "../src/index";
import { nostrEventId } from "../src/nostr-verify";
import { meteredDb, meteredEnv } from "./helpers/d1-meter";
import {
  buildSwarmWork, conflictFields, factsFromContent, parseSwarmWorkQuery, spotcheckSelected, swarmJsonBody, swarmNdjsonBody,
  type FactSet, type SwarmQuery,
} from "../src/swarm-scheduler";

const ORIGIN = "https://klickymart.com";
const e = env as unknown as Env;
const TOKEN = "swarm-work-test-token";
const NOW = 1_800_000_000;
const DATE = "2026-12-18";

function pk(): string {
  return bytesToHex(secp.schnorr.getPublicKey(secp.utils.randomSecretKey()));
}

function signFollow(ownerSk: Uint8Array, d: string, members: string[]) {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(ownerSk));
  const tags = [["d", d], ["L", "klickymart"], ...members.map((m) => ["p", m])];
  const ev = { pubkey, created_at: NOW - 10, kind: 30000, tags, content: "" };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), ownerSk)) };
}

function record(pubkey: string, domain: string, created: number, content: Record<string, unknown>, id = bytesToHex(secp.utils.randomSecretKey())) {
  return {
    pubkey, d: domain, id, created_at: created,
    raw_json: JSON.stringify({
      id, pubkey, created_at: created, kind: 31420, tags: [["d", domain]],
      content: JSON.stringify({ d: domain, ...content }),
    }),
  };
}

interface Mem {
  demand: { domain: string; reason: string; hits: number; first_seen_at: number; last_seen_at: number; state: string }[];
  records: ReturnType<typeof record>[];
  follow: { pubkey: string; d: string; raw_json: string }[];
  sqls: string[];
}

function memDb(mem: Mem): D1Database {
  return {
    prepare(sql: string) {
      const stmt = {
        args: [] as unknown[],
        bind(...args: unknown[]) { this.args = args; return this; },
        async all() { mem.sqls.push(sql); return { results: run(sql, this.args, mem) }; },
        async first() { mem.sqls.push(sql); return run(sql, this.args, mem)[0] ?? null; },
        async run() { mem.sqls.push(sql); return { success: true }; },
      };
      return stmt;
    },
  } as unknown as D1Database;
}

function run(sql: string, args: unknown[], mem: Mem): Record<string, unknown>[] {
  if (sql.includes("FROM demand_domains")) {
    const pending = mem.demand.filter((r) => r.state === "pending")
      .sort((a, b) => b.hits - a.hits || b.last_seen_at - a.last_seen_at);
    if (sql.includes("site_records")) {
      const tail = sql.includes("LIMIT ?") ? 3 : 2;
      const since = Number(args[args.length - tail]);
      const until = Number(args[args.length - tail + 1]);
      const pubs = new Set(args.slice(0, args.length - tail).map((x) => String(x)));
      const covered = (domain: string) => mem.records.some((r) => r.d === domain && pubs.has(r.pubkey) && r.created_at >= since && r.created_at <= until);
      if (sql.includes("NOT EXISTS")) {
        const limit = Number(args[args.length - 1]);
        return pending.filter((r) => !covered(r.domain)).slice(0, limit);
      }
      return pending.filter((r) => covered(r.domain)).slice(0, 500).map((r) => ({ domain: r.domain }));
    }
    const limit = Number(args[0] ?? 200);
    return pending.slice(0, limit);
  }
  if (sql.includes("FROM follow_sets")) {
    const [pubkey, d] = args;
    return mem.follow.filter((r) => r.pubkey === pubkey && r.d === d);
  }
  if (sql.includes("FROM site_records") && sql.includes("pubkey IN")) {
    const limit = Number(args[args.length - 1]);
    const bounded = sql.includes("created_at <=");
    const until = bounded ? Number(args[args.length - 2]) : Number.POSITIVE_INFINITY;
    const since = bounded ? Number(args[args.length - 3]) : Number(args[args.length - 2]);
    const pubs = new Set(args.slice(0, bounded ? -3 : -2).map((x) => String(x)));
    return mem.records.filter((r) => pubs.has(r.pubkey) && r.created_at >= since && r.created_at <= until)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, limit);
  }
  if (sql.includes("FROM site_records") && sql.includes("pubkey = ?") && sql.includes("d IN")) {
    const pubkey = String(args[0]);
    const since = Number(args[args.length - 1]);
    const domains = new Set(args.slice(1, -1).map((x) => String(x)));
    return mem.records.filter((r) => r.pubkey === pubkey && domains.has(r.d) && r.created_at >= since);
  }
  if (sql.includes("SELECT * FROM site_records") || sql.includes("pubkey !=") || sql.includes("kind = 420")) {
    throw new Error(`forbidden scan: ${sql}`);
  }
  return [];
}

function q(over: Partial<SwarmQuery> = {}): SwarmQuery {
  return { freshnessDays: 30, spotcheckPct: 5, limit: 100, date: DATE, format: "ndjson", ...over };
}

const auth = (path: string, token = TOKEN) => new Request(`${ORIGIN}${path}`, { headers: { Authorization: `Bearer ${token}` } });

describe("GET /submit/swarm-work.ndjson auth and cache", () => {
  it("rejects a missing or wrong bearer, ignores a query token, and is not an edge-cache route", async () => {
    setEdgeCacheEnabled(true);
    const withToken = { ...e, INGEST_TOKEN: TOKEN };
    const queryToken = await handleRequest(new Request(`${ORIGIN}/submit/swarm-work.ndjson?token=${TOKEN}`), withToken);
    expect(queryToken.status).toBe(401);
    expect(queryToken.headers.get("Cache-Control")).toContain("no-store");
    expect(await queryToken.text()).not.toContain(TOKEN);
    const bad = await handleRequest(auth("/submit/swarm-work.ndjson", "nope"), withToken);
    expect(bad.status).toBe(401);
    const missing = await handleRequest(new Request(`${ORIGIN}/submit/swarm-work.ndjson`), withToken);
    expect(missing.status).toBe(401);
    expect((await missing.json() as { error: { code: string } }).error.code).toBe("unauthorized");
    const disabled = await handleRequest(auth("/submit/swarm-work.ndjson"), { ...e, INGEST_TOKEN: "" });
    expect(disabled.status).toBe(404);
    expect((await disabled.json() as { error: { code: string } }).error.code).toBe("disabled");
    expect(planEdgeCache(new Request(`${ORIGIN}/submit/swarm-work.ndjson`), e as unknown as { KM_EDGE_CACHE?: string })).toBeNull();
    setEdgeCacheEnabled(null);
  });

  it("answers an authenticated pull with no-store NDJSON and does not scan site_records", async () => {
    const meter = meteredDb(env.DB);
    const scout = pk();
    const res = await handleRequest(auth("/submit/swarm-work.ndjson?format=json&date=2026-12-18"), {
      ...meteredEnv(e, meter),
      INGEST_TOKEN: TOKEN,
      KM_SWARM_TRUST_LIST: "",
      KM_SWARM_TRUSTED_PUBKEYS: scout,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const body = await res.json() as { skipped_covered_by_swarm: number; buckets: { conflict: { count: number }; slack: { count: number }; spotcheck: { count: number } }; numeric_reputation_score: null };
    expect(body.numeric_reputation_score).toBeNull();
    expect(body.buckets.conflict.count).toBeGreaterThanOrEqual(0);
    expect(typeof body.skipped_covered_by_swarm).toBe("number");
    const sql = meter.statements().join("\n");
    expect(sql).not.toContain("SELECT * FROM site_records");
    expect(sql).not.toContain("pubkey !=");
    expect(sql).not.toContain("kind = 420");
    expect(sql).toContain("pubkey IN");
    expect(sql).toContain("created_at >= ?");
    expect(sql).toContain("created_at <= ?");
  });

  it("emits valid NDJSON and the skipped/truncated headers with no # meta line", async () => {
    const res = await handleRequest(auth("/submit/swarm-work.ndjson"), { ...e, INGEST_TOKEN: TOKEN, SWARM_SPOTCHECK_SALT: "header-secret" });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-KM-Skipped-Swarm")).toMatch(/^\d+$/);
    expect(res.headers.get("X-KM-Truncated")).toMatch(/^[01]$/);
    const text = await res.text();
    expect(text).not.toContain("# meta");
    for (const line of text.split("\n")) {
      if (!line) continue;
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});

describe("swarm work buckets", () => {
  it("skips a fresh non-conflicting swarm cover, keeps not-in-index in slack, and ignores an untrusted key", async () => {
    const scout = pk();
    const sybil = pk();
    const covered = "zz-swarm-covered.example";
    const missing = "zz-swarm-missing.example";
    const mem: Mem = {
      sqls: [],
      follow: [],
      demand: [
        { domain: covered, reason: "shallow-checkout", hits: 9, first_seen_at: 1, last_seen_at: 2, state: "pending" },
        { domain: missing, reason: "not-in-index", hits: 8, first_seen_at: 1, last_seen_at: 2, state: "pending" },
        { domain: "zz-swarm-done.example", reason: "shallow-checkout", hits: 1, first_seen_at: 1, last_seen_at: 1, state: "crawled" },
      ],
      records: [
        record(scout, covered, NOW - 86400, { status: "crawled", guest: true, co: 2, checkout_map: { first_blocker: { kind: "none" } } }),
        record(sybil, missing, NOW - 86400, { status: "crawled", guest: true, co: 3 }),
      ],
    };
    const built = await buildSwarmWork({ DB: memDb(mem), KM_SWARM_TRUSTED_PUBKEYS: scout }, q({ spotcheckPct: 0 }), NOW);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.result.meta.skipped_covered_by_swarm).toBe(1);
    expect(built.result.items.filter((i) => i.bucket === "slack").map((i) => i.domain)).toEqual([missing]);
    expect(built.result.items.some((i) => i.domain === covered && i.bucket !== "spotcheck")).toBe(false);
    expect(JSON.stringify(built.result)).not.toContain(sybil);
    expect(built.result.meta.numeric_reputation_score).toBeNull();
    expect(built.result.meta.km009).toContain("not-in-index");
    const sql = mem.sqls.join("\n");
    expect(sql).not.toContain("SELECT * FROM site_records");
    expect(sql).not.toContain("pubkey !=");
    expect(sql).not.toContain("kind = 420");
    expect(sql).toContain("state = 'pending'");
  });

  it("emits one conflict line when trusted keys disagree and drops tag-only noise", async () => {
    const a = pk();
    const b = pk();
    const extras = Array.from({ length: 8 }, () => pk());
    const sybil = pk();
    const domain = "zz-swarm-conflict.example";
    const agree = "zz-swarm-agree.example";
    const mem: Mem = {
      sqls: [], follow: [],
      demand: [{ domain, reason: "stale-report:login-wall", hits: 4, first_seen_at: 1, last_seen_at: 3, state: "pending" }],
      records: [
        record(a, domain, NOW - 100, { status: "crawled", guest: true, co: 1, name: "A" }),
        record(b, domain, NOW - 90, { status: "crawled", guest: false, co: 1, name: "B" }),
        ...extras.map((pkh) => record(pkh, domain, NOW - 80, { status: "crawled", guest: false, co: 1 })),
        record(sybil, domain, NOW - 70, { status: "error", guest: true, co: 3 }),
        record(a, agree, NOW - 50, { status: "crawled", guest: 1, co: 1, name: "one" }),
        record(b, agree, NOW - 40, { status: "crawled", guest: true, co: 2, name: "two" }),
      ],
    };
    const built = await buildSwarmWork({ DB: memDb(mem), KM_SWARM_TRUSTED_PUBKEYS: [a, b, ...extras].join(",") }, q({ spotcheckPct: 0 }), NOW);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const conflicts = built.result.items.filter((i) => i.bucket === "conflict");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.domain).toBe(domain);
    expect(conflicts[0]?.conflicting_fields).toEqual(["guest"]);
    expect(conflicts[0]?.authors).toHaveLength(10);
    expect(conflicts[0]?.authors?.some((author) => author.pubkey === sybil)).toBe(false);
    expect(built.result.items.filter((i) => i.domain === domain)).toHaveLength(1);
    expect(built.result.items.some((i) => i.domain === agree && i.bucket === "conflict")).toBe(false);
    expect(built.result.meta.skipped_covered_by_swarm).toBe(0);
  });

  it("conflicts on status and co delta >= 2, not on co delta 1", () => {
    const base: FactSet = { status: "crawled", guest: true, first_blocker: "none", bolt11_no_browser: false, co: 1 };
    expect(conflictFields([base, { ...base, co: 2 }])).toEqual([]);
    expect(conflictFields([base, { ...base, co: 3 }])).toEqual(["co"]);
    expect(conflictFields([base, { ...base, status: "error" }])).toEqual(["status"]);
    expect(conflictFields([factsFromContent({ status: "crawled", guest: 1, bolt11_no_browser: { verified: true } }), factsFromContent({ status: "crawled", guest: true, bolt11_no_browser: false })])).toEqual(["bolt11_no_browser"]);
  });

  it("samples spot-checks deterministically for a fixed date and never targets FloppyKit", async () => {
    const floppy = pk();
    const scouts = Array.from({ length: 30 }, () => pk());
    const mem: Mem = { sqls: [], follow: [], demand: [], records: [] };
    scouts.forEach((pubkey, i) => {
      mem.records.push(record(pubkey, `zz-spot-${i}.example`, NOW - 1000 - i, { status: "crawled", guest: true, co: 2 }));
    });
    mem.records.push(record(floppy, "zz-spot-floppy.example", NOW - 10, { status: "crawled", guest: false, co: 0 }));
    const envSwarm = { DB: memDb(mem), KM_SWARM_TRUSTED_PUBKEYS: [floppy, ...scouts].join(","), CRAWLER_PUBKEY_HEX: floppy, SWARM_SPOTCHECK_SALT: "spot-test-secret" };
    const once = await buildSwarmWork(envSwarm, q({ spotcheckPct: 100, limit: 300 }), NOW);
    const twice = await buildSwarmWork(envSwarm, q({ spotcheckPct: 100, limit: 300 }), NOW);
    expect(once.ok && twice.ok).toBe(true);
    if (!once.ok || !twice.ok) return;
    const spots = once.result.items.filter((i) => i.bucket === "spotcheck");
    expect(spots).toEqual(twice.result.items.filter((i) => i.bucket === "spotcheck"));
    expect(spots).toHaveLength(25);
    expect(spots.every((i) => i.target_pubkey && spotcheckSelected(DATE, i.target_pubkey, i.domain, 100, "spot-test-secret"))).toBe(true);
    expect(spots.some((i) => i.target_pubkey === floppy || i.domain === "zz-spot-floppy.example")).toBe(false);
    expect(new Set(spots.map((i) => i.domain)).size).toBe(25);
    expect(once.result.meta.trusted_count).toBe(scouts.length);
    const partial = await buildSwarmWork(envSwarm, q({ spotcheckPct: 20, limit: 300 }), NOW);
    const partialAgain = await buildSwarmWork(envSwarm, q({ spotcheckPct: 20, limit: 300 }), NOW);
    expect(partial.ok && partialAgain.ok).toBe(true);
    if (!partial.ok || !partialAgain.ok) return;
    expect(partial.result.items.filter((i) => i.bucket === "spotcheck")).toEqual(partialAgain.result.items.filter((i) => i.bucket === "spotcheck"));
  });

  it("is an empty-swarm fallback when both trust settings are unset", async () => {
    const mem: Mem = {
      sqls: [], follow: [],
      demand: [
        { domain: "zz-empty-a.example", reason: "not-in-index", hits: 3, first_seen_at: 1, last_seen_at: 2, state: "pending" },
        { domain: "zz-empty-b.example", reason: "shallow-checkout", hits: 2, first_seen_at: 1, last_seen_at: 2, state: "pending" },
      ],
      records: [record(pk(), "zz-empty-a.example", NOW - 10, { status: "crawled", guest: true, co: 3 })],
    };
    const built = await buildSwarmWork({ DB: memDb(mem) }, q(), NOW);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.result.meta.trusted_count).toBe(0);
    expect(built.result.items.filter((i) => i.bucket === "conflict")).toEqual([]);
    expect(built.result.items.filter((i) => i.bucket === "spotcheck")).toEqual([]);
    expect(built.result.items.map((i) => i.domain)).toEqual(["zz-empty-a.example", "zz-empty-b.example"]);
    expect(built.result.items.every((i) => i.bucket === "slack")).toBe(true);
    expect(mem.sqls.join("\n")).not.toContain("site_records");
  });

  it("reads a verified follow set and does not fall through to the CSV", async () => {
    const owner = secp.utils.randomSecretKey();
    const member = pk();
    const csvOnly = pk();
    const ev = signFollow(owner, "klickymart-swarm", [member]);
    const mem: Mem = {
      sqls: [],
      demand: [{ domain: "zz-list.example", reason: "not-in-index", hits: 1, first_seen_at: 1, last_seen_at: 1, state: "pending" }],
      follow: [{ pubkey: ev.pubkey, d: "klickymart-swarm", raw_json: JSON.stringify(ev) }],
      records: [record(member, "zz-list-covered.example", NOW - 5, { status: "crawled", guest: false, co: 2 })],
    };
    mem.demand.push({ domain: "zz-list-covered.example", reason: "shallow-checkout", hits: 5, first_seen_at: 1, last_seen_at: 2, state: "pending" });
    const built = await buildSwarmWork({
      DB: memDb(mem),
      KM_SWARM_TRUST_LIST: `30000:${ev.pubkey}:klickymart-swarm`,
      KM_SWARM_TRUSTED_PUBKEYS: csvOnly,
    }, q({ spotcheckPct: 0 }), NOW);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.result.meta.trusted_count).toBe(1);
    expect(built.result.meta.skipped_covered_by_swarm).toBe(1);
    expect(built.result.items.map((i) => i.domain)).toEqual(["zz-list.example"]);
    expect(JSON.stringify(built.result)).not.toContain(csvOnly);
  });

  it("clamps query params and keeps an empty NDJSON body from becoming a 503", async () => {
    const bad = parseSwarmWorkQuery(new URLSearchParams("date=2026-13-40"), NOW);
    expect(bad.ok).toBe(false);
    const clamped = parseSwarmWorkQuery(new URLSearchParams("freshness_days=0&spotcheck_pct=50&limit=9999&format=json"), NOW);
    expect(clamped.ok).toBe(true);
    if (!clamped.ok) return;
    expect(clamped.q).toMatchObject({ freshnessDays: 1, spotcheckPct: 20, limit: 300, format: "json" });
    const empty = swarmNdjsonBody({
      items: [],
      meta: {
        skipped_covered_by_swarm: 0,
        buckets: { conflict: 0, slack: 0, spotcheck: 0 },
        emitted: { conflict: 0, slack: 0, spotcheck: 0, total: 0 },
        freshness_days: 30, spotcheck_pct: 5, date: DATE, limit: 100, trusted_count: 0,
        spotcheck_cap: 25, record_read_cap: 200, demand_read_cap: 200, truncated: false,
        km009: "KM-009", numeric_reputation_score: null,
      },
    });
    expect(empty.workLines).toBe(0);
    expect(empty.body).toBe("");
    expect(empty.body).not.toContain("# meta");
    const res = new Response(empty.body, { status: 200, headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "X-KM-Empty-OK": "1" } });
    const guarded = await nonEmpty(res, new Request(`${ORIGIN}/submit/swarm-work.ndjson`));
    expect(guarded.status).toBe(200);
    const json = swarmJsonBody({
      items: [{ domain: "a.example", bucket: "slack", reason: "not-in-index", hits: 1 }],
      meta: {
        skipped_covered_by_swarm: 4,
        buckets: { conflict: 0, slack: 1, spotcheck: 0 },
        emitted: { conflict: 0, slack: 1, spotcheck: 0, total: 1 },
        freshness_days: 30, spotcheck_pct: 5, date: DATE, limit: 100, trusted_count: 0,
        spotcheck_cap: 25, record_read_cap: 200, demand_read_cap: 200, truncated: false,
        km009: "KM-009", numeric_reputation_score: null,
      },
    });
    expect(json.skipped_covered_by_swarm).toBe(4);
    expect((json.buckets as { slack: { count: number } }).slack.count).toBe(1);
    const line = swarmNdjsonBody({
      items: [{ domain: "a.example", bucket: "slack", reason: "not-in-index", hits: 1 }],
      meta: {
        skipped_covered_by_swarm: 4,
        buckets: { conflict: 0, slack: 1, spotcheck: 0 },
        emitted: { conflict: 0, slack: 1, spotcheck: 0, total: 1 },
        freshness_days: 30, spotcheck_pct: 5, date: DATE, limit: 100, trusted_count: 0,
        spotcheck_cap: 25, record_read_cap: 200, demand_read_cap: 200, truncated: false,
        km009: "KM-009", numeric_reputation_score: null,
      },
    });
    expect(line.body.split("\n").filter(Boolean).every((row) => JSON.parse(row))).toBe(true);
    expect(line.body).not.toContain("# meta");
  });

  it("fails closed with an empty spot-check secret and changes selection when the secret changes", async () => {
    const scouts = Array.from({ length: 30 }, () => pk());
    const mem: Mem = { sqls: [], follow: [], demand: [], records: [] };
    scouts.forEach((pubkey, i) => {
      mem.records.push(record(pubkey, `zz-hmac-${i}.example`, NOW - 1000 - i, { status: "crawled", guest: true, co: 2 }));
    });
    const closed = await buildSwarmWork({ DB: memDb(mem), KM_SWARM_TRUSTED_PUBKEYS: scouts.join(","), SWARM_SPOTCHECK_SALT: "   ", INGEST_TOKEN: "" }, q({ spotcheckPct: 100, limit: 300 }), NOW);
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.result.items.filter((i) => i.bucket === "spotcheck")).toEqual([]);
    expect(closed.result.meta.warning).toContain("spot-checks disabled");
    const a = await buildSwarmWork({ DB: memDb(mem), KM_SWARM_TRUSTED_PUBKEYS: scouts.join(","), SWARM_SPOTCHECK_SALT: "salt-a" }, q({ spotcheckPct: 100, limit: 300 }), NOW);
    const b = await buildSwarmWork({ DB: memDb(mem), KM_SWARM_TRUSTED_PUBKEYS: scouts.join(","), INGEST_TOKEN: "salt-b" }, q({ spotcheckPct: 100, limit: 300 }), NOW);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    const domains = (res: typeof a) => res.result.items.filter((i) => i.bucket === "spotcheck").map((i) => i.domain).join(",");
    expect(domains(a)).not.toBe(domains(b));
    expect(spotcheckSelected(DATE, scouts[0]!, "zz-hmac-0.example", 100, "salt-a")).not.toBe(spotcheckSelected(DATE, scouts[0]!, "zz-hmac-0.example", 100, ""));
  });

  it("keeps rank 201+ in slack when more than 200 demand rows are swarm-covered on real D1", async () => {
    const scout = pk();
    const prefix = `zz-rank-${scout.slice(0, 8)}`;
    const domains = Array.from({ length: 210 }, (_, i) => `${prefix}-${String(i).padStart(3, "0")}.example`);
    try {
      for (let i = 0; i < domains.length; i++) {
        await env.DB.prepare(
          "INSERT OR REPLACE INTO demand_domains (domain, reason, hits, first_seen_at, last_seen_at, state) VALUES (?, 'not-in-index', ?, 1, 2, 'pending')",
        ).bind(domains[i], 9_000_000 - i).run();
      }
      for (let i = 0; i < 200; i++) {
        const row = record(scout, domains[i]!, NOW - 100, { status: "crawled", guest: true, co: 2 });
        await env.DB.prepare("INSERT OR REPLACE INTO site_records (pubkey, d, id, created_at, raw_json, relays) VALUES (?, ?, ?, ?, ?, 'test')")
          .bind(row.pubkey, row.d, row.id, row.created_at, row.raw_json).run();
      }
      const built = await buildSwarmWork({ DB: env.DB, KM_SWARM_TRUSTED_PUBKEYS: scout, SWARM_SPOTCHECK_SALT: "rank-secret" }, q({ spotcheckPct: 0, limit: 300 }), NOW);
      expect(built.ok).toBe(true);
      if (!built.ok) return;
      const slack = built.result.items.filter((i) => i.bucket === "slack").map((i) => i.domain);
      expect(slack).toContain(domains[200]);
      expect(slack).not.toContain(domains[0]);
      expect(built.result.meta.skipped_covered_by_swarm).toBe(200);
      expect(built.result.meta.km009).toContain("not-in-index");
    } finally {
      for (const domain of domains) {
        await env.DB.prepare("DELETE FROM demand_domains WHERE domain = ?").bind(domain).run();
        await env.DB.prepare("DELETE FROM site_records WHERE pubkey = ? AND d = ?").bind(scout, domain).run();
      }
    }
  });
});
