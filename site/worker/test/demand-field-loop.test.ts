/** GO-KM-UTILITY-3 Option C1: private demand queue and unsigned flag_stale_checkout. */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:test";
import { handleRequest, type Env } from "../src/router";
import { CACHED_MCP_TOOLS, planEdgeCache, setEdgeCacheEnabled } from "../src/edge-cache";
import { MCP_BODY_MAX } from "../src/mcp";
import { REVIEW_LIMITS } from "../src/reviews";
import { utcDayOf } from "../src/ratelimit";
import {
  bearerOk, contributeHintFor, demandItemsFromChecks, gateDemandDomain, readDemandQueue, recordDemand, resetDemandState, scrubFlagNote, DEMAND_DAILY_CAP, DEMAND_READ_LIMIT,
} from "../src/demand";
import { measure, meteredDb, meteredEnv, type MeteredDb } from "./helpers/d1-meter";

const e = env as unknown as Env;
const ORIGIN = "https://klickymart.com";
const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, { headers: { Accept: "application/json", ...headers } });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...headers }, body: JSON.stringify(body) });

async function row(domain: string) {
  return env.DB.prepare("SELECT domain, reason, hits, state FROM demand_domains WHERE domain = ?").bind(domain).first<{ domain: string; reason: string; hits: number; state: string }>();
}
async function countTable(table: string): Promise<number> {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return r?.n ?? 0;
}

beforeEach(() => { setEdgeCacheEnabled(false); resetDemandState(); });
afterEach(() => { setEdgeCacheEnabled(null); });

describe("demand gate", () => {
  it("rejects IPs, reserved names, and the submit blocklist; accepts a public registrable domain", () => {
    expect(gateDemandDomain("1.2.3.4")).toBeNull();
    expect(gateDemandDomain("127.0.0.1")).toBeNull();
    expect(gateDemandDomain("foo.local")).toBeNull();
    expect(gateDemandDomain("a.internal")).toBeNull();
    expect(gateDemandDomain("x.onion")).toBeNull();
    expect(gateDemandDomain("wacaco.com")).toBeNull();
    expect(gateDemandDomain("https://Shop.Example.com/path?x=1")?.domain).toBe("example.com");
    expect(demandItemsFromChecks([
      { domain: "1.2.3.4", verdict: "not-in-index" },
      { domain: "foo.local", verdict: "not-in-index" },
      { domain: "wacaco.com", verdict: "not-in-index" },
      { domain: "zz-ok-demand.com", verdict: "not-in-index" },
      { domain: "store.google.com", verdict: "reachable", checkout_known: true },
      { domain: "store.google.com", verdict: "reachable", checkout_known: false },
    ]).map((x) => `${x.domain}:${x.reason}`)).toEqual(["zz-ok-demand.com:not-in-index", "store.google.com:shallow-checkout"]);
  });

  it("contribute_hint is present for a miss, a shallow store, or a stale record, and absent for a fresh deep store", () => {
    const now = 1_800_000_000;
    expect(contributeHintFor({ verdict: "not-in-index" }, now)?.ranking_weight).toBe(0);
    expect(contributeHintFor({ checkout_known: false, record_ts: now }, now)?.zero_key).toContain("flag_stale_checkout");
    expect(contributeHintFor({ checkout_known: true, record_ts: now - 31 * 86400 }, now)?.signed_nostr).toContain("lud16");
    expect(contributeHintFor({ checkout_known: true, verdict: "reachable", record_ts: now - 86400 }, now)).toBeUndefined();
    expect(scrubFlagNote("see https://evil.example/phish and viagra now")).not.toMatch(/https?:|viagra/);
    expect(bearerOk("Bearer secret", "secret")).toBe(true);
    expect(bearerOk("Bearer secret", "secretx")).toBe(false);
    expect(bearerOk("Bearer ", "secret")).toBe(false);
  });
});

describe("GET /check demand capture", () => {
  it("records a valid miss, skips self, blocklist, IP, and invalid hosts", async () => {
    const miss = await (await handleRequest(get("/check?domain=zz-miss-demand.com"), e)).json<{ verdict: string; contribute_hint: { ranking_weight: number } }>();
    expect(miss.verdict).toBe("not-in-index");
    expect(miss.contribute_hint.ranking_weight).toBe(0);
    expect(await row("zz-miss-demand.com")).toMatchObject({ reason: "not-in-index", hits: 1, state: "pending" });

    await handleRequest(get("/check?domain=zz-self-demand.com", { "X-KM-Source": "self" }), e);
    expect(await row("zz-self-demand.com")).toBeNull();

    for (const d of ["1.2.3.4", "foo.local", "wacaco.com", "not a domain"]) {
      await handleRequest(get(`/check?domain=${encodeURIComponent(d)}`), e);
      expect(await row(d), d).toBeNull();
    }
  });

  it("dedupes in-isolate for 10 minutes and SQL-gates a second write", async () => {
    const now = 1_700_000_100;
    await recordDemand(env.DB, [{ domain: "dedupe-demand.com", reason: "not-in-index" }], now);
    await recordDemand(env.DB, [{ domain: "dedupe-demand.com", reason: "not-in-index" }], now + 30);
    expect((await row("dedupe-demand.com"))?.hits).toBe(1);
    resetDemandState();
    await recordDemand(env.DB, [{ domain: "dedupe-demand.com", reason: "shallow-checkout" }], now + 60);
    expect(await row("dedupe-demand.com")).toMatchObject({ hits: 1, reason: "not-in-index" });
  });

  it("caps new domains at 500/day without a per-miss COUNT(*) and keeps a batch to one demand statement", async () => {
    const now = 1_700_000_200;
    const m: MeteredDb = meteredDb(env.DB);
    await recordDemand(m.db, [
      { domain: "batch-a-demand.com", reason: "not-in-index" },
      { domain: "batch-b-demand.com", reason: "not-in-index" },
      { domain: "batch-c-demand.com", reason: "not-in-index" },
    ], now);
    const demandSql = m.statements().filter((s) => s.includes("demand_domains"));
    expect(demandSql).toHaveLength(1);
    expect(m.statements().some((s) => /COUNT\(\*\)/i.test(s))).toBe(false);
    expect(await row("batch-a-demand.com")).toMatchObject({ hits: 1 });

    resetDemandState();
    await env.DB.prepare("DELETE FROM rate_limits WHERE k = ?").bind(`demand:new:${utcDayOf(now * 1000)}`).run();
    for (let i = 0; i < 51; i++) {
      const items = Array.from({ length: 10 }, (_, j) => ({ domain: `dcap-${i}-${j}.com`, reason: "not-in-index" }));
      await recordDemand(env.DB, items, now);
    }
    const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM demand_domains WHERE domain LIKE 'dcap-%'").first<{ n: number }>())?.n ?? 0;
    expect(n).toBe(DEMAND_DAILY_CAP);

    resetDemandState();
    const day = utcDayOf(now * 1000);
    await env.DB.prepare("INSERT INTO rate_limits (k, n, exp) VALUES (?, 500, ?) ON CONFLICT(k) DO UPDATE SET n = 500").bind(`demand:new:${day}`, now + 86400).run();
    await recordDemand(env.DB, [{ domain: "over-global-demand.com", reason: "not-in-index" }], now);
    expect(await row("over-global-demand.com")).toBeNull();
  }, 30000);

  it("batch /check writes only the valid misses", async () => {
    const res = await handleRequest(get("/check?domains=zz-ba-demand.com,zz-bb-demand.com,1.2.3.4,foo.local,wacaco.com"), e);
    expect(res.status).toBe(200);
    const got = (await env.DB.prepare("SELECT domain FROM demand_domains WHERE domain IN ('zz-ba-demand.com','zz-bb-demand.com','1.2.3.4','foo.local','wacaco.com')").all<{ domain: string }>()).results?.map((r) => r.domain).sort();
    expect(got).toEqual(["zz-ba-demand.com", "zz-bb-demand.com"]);
  });

  it("records a shallow indexed store and leaves a deep-store cache hit at one visit statement", async () => {
    await env.DB.prepare("DELETE FROM demand_domains WHERE domain = 'store.google.com'").run();
    const j = await (await handleRequest(get("/check?domain=store.google.com"), e)).json<{ checkout_known: boolean; contribute_hint?: { zero_key: string }; trust_tier?: string }>();
    expect(j.checkout_known).toBe(false);
    expect(j.contribute_hint?.zero_key).toContain("never changes rank");
    expect(await row("store.google.com")).toMatchObject({ reason: "shallow-checkout", state: "pending" });
    const tier = j.trust_tier;

    setEdgeCacheEnabled(true);
    const req = () => get("/check?domain=store.google.com");
    await handleRequest(req(), e);
    const m = meteredDb(env.DB);
    const hit = await measure(m, () => handleRequest(req(), meteredEnv(e, m)));
    expect(hit.queries).toBe(1);
    expect(hit.sqls[0]).toContain("agent_visits");
    expect(hit.sqls.join("\n")).not.toContain("demand_domains");
    const again = await (await handleRequest(req(), e)).json<{ trust_tier?: string; unverified_agent_signal?: unknown }>();
    expect(again.trust_tier).toBe(tier);
    expect(again.unverified_agent_signal).toBeUndefined();
  });

  it("puts contribute_hint on check_domain and get_checkout_map for a shallow store", async () => {
    const call = async (name: string, args: Record<string, unknown>) => (await (await handleRequest(post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), e)).json<{ result: { structuredContent: { contribute_hint?: { signed_nostr: string } } } }>()).result.structuredContent;
    const check = await call("check_domain", { domain: "store.google.com" });
    expect(check.contribute_hint?.signed_nostr).toContain("lud16");
    const map = await call("get_checkout_map", { domain: "store.google.com" });
    expect(map.contribute_hint?.signed_nostr).toContain("kind 422");
  });
});

describe("flag_stale_checkout", () => {
  const flag = (body: unknown, ip = "203.0.113.10") => handleRequest(post("/recheck-request", body, { "cf-connecting-ip": ip }), e);
  const mcpFlag = (body: unknown, ip = "203.0.113.11") => handleRequest(post("/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "flag_stale_checkout", arguments: body },
  }, { "cf-connecting-ip": ip }), e);

  it("queues over HTTP and MCP, strips the note, and does not touch reviews or rank", async () => {
    const reviews = await countTable("reviews");
    const experiences = await countTable("experiences");
    const before = await (await handleRequest(get("/check?domain=store.google.com"), e)).json<{ trust_tier?: string }>();
    const http = await (await flag({ domain: "https://store.google.com/cart", stage: "checkout", blocker: "captcha", note: "see https://evil.example/phish viagra" })).json<Record<string, unknown>>();
    expect(http).toEqual({ ok: true, queued_for_crawler: true, ranking_weight: 0, public_display: false });
    const stored = await env.DB.prepare("SELECT * FROM demand_domains WHERE domain = 'store.google.com'").first<Record<string, unknown>>();
    expect(stored?.reason).toBe("stale-report:captcha");
    expect(JSON.stringify(stored)).not.toMatch(/evil\.example|viagra|note/);
    expect(await countTable("reviews")).toBe(reviews);
    expect(await countTable("experiences")).toBe(experiences);

    const call = await (await mcpFlag({ domain: "store.google.com", stage: "payment", blocker: "login-wall", note: "short" })).json<{ result: { structuredContent: Record<string, unknown>; isError?: boolean } }>();
    expect(call.result.isError).toBeFalsy();
    expect(call.result.structuredContent).toEqual({ ok: true, queued_for_crawler: true, ranking_weight: 0, public_display: false });
    expect((await row("store.google.com"))?.reason).toBe("stale-report:login-wall");

    const after = await (await handleRequest(get("/check?domain=store.google.com"), e)).json<Record<string, unknown>>();
    expect(after.trust_tier).toBe(before.trust_tier);
    expect(JSON.stringify(after)).not.toContain("unverified_agent_signal");
    expect(JSON.stringify(after)).not.toContain("evil.example");
  });

  it("rejects unknown, blocklisted, and bad enums, and enforces rate limits", async () => {
    const missing = await (await flag({ domain: "not-in-klickymart-demand.com", stage: "cart", blocker: "robots" })).json<{ error: { code: string } }>();
    expect(missing.error.code).toBe("not_in_index");
    expect(await row("not-in-klickymart-demand.com")).toBeNull();
    const blocked = await (await flag({ domain: "wacaco.com", stage: "cart", blocker: "robots" })).json<{ error: { code: string } }>();
    expect(blocked.error.code).toBe("bad_domain");
    const ip = await (await flag({ domain: "1.2.3.4", stage: "cart", blocker: "robots" })).json<{ error: { code: string } }>();
    expect(ip.error.code).toBe("bad_domain");
    expect((await flag({ domain: "store.google.com", stage: "nope", blocker: "captcha" })).status).toBe(400);
    expect((await flag({ domain: "store.google.com", stage: "cart", blocker: "spam" })).status).toBe(400);
    expect((await flag({ domain: "store.google.com", stage: "cart", blocker: "captcha", note: "x".repeat(141) })).status).toBe(400);

    const ip6 = "203.0.113.60";
    for (let i = 0; i < 5; i++) expect((await flag({ domain: "store.google.com", stage: "cart", blocker: "out-of-stock" }, ip6)).status).toBe(200);
    expect((await flag({ domain: "store.google.com", stage: "cart", blocker: "out-of-stock" }, ip6)).status).toBe(429);

    const now = Math.floor(Date.now() / 1000);
    const day = utcDayOf(now * 1000);
    await env.DB.prepare("INSERT INTO rate_limits (k, n, exp) VALUES (?, 100, ?) ON CONFLICT(k) DO UPDATE SET n = 100").bind(`demand:flag:g:${day}`, now + 86400).run();
    expect((await flag({ domain: "store.google.com", stage: "cart", blocker: "changed-url" }, "203.0.113.61")).status).toBe(429);
  });

  it("stays out of the MCP read cache", () => {
    expect(CACHED_MCP_TOOLS).not.toContain("flag_stale_checkout");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "flag_stale_checkout", arguments: { domain: "store.google.com", stage: "cart", blocker: "captcha" } } });
    const req = new Request(`${ORIGIN}/mcp`, { method: "POST", body });
    expect(planEdgeCache(req, e as unknown as { KM_EDGE_CACHE?: string }, body)).toBeNull();
  });
});

describe("GET /submit/demand.ndjson", () => {
  it("requires a constant-time bearer header, ignores a query token, and caps at 200", async () => {
    const token = "demand-test-token";
    const withToken = { ...e, INGEST_TOKEN: token };
    const q = await handleRequest(new Request(`${ORIGIN}/submit/demand.ndjson?token=${token}`), withToken);
    expect(q.status).toBe(401);
    expect(q.headers.get("Cache-Control")).toContain("no-store");
    const bad = await handleRequest(new Request(`${ORIGIN}/submit/demand.ndjson`, { headers: { Authorization: "Bearer wrong" } }), withToken);
    expect(bad.status).toBe(401);
    const disabled = await handleRequest(new Request(`${ORIGIN}/submit/demand.ndjson`, { headers: { Authorization: `Bearer ${token}` } }), { ...e, INGEST_TOKEN: "" });
    expect(disabled.status).toBe(404);

    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 201; i++) {
      stmts.push(env.DB.prepare("INSERT OR REPLACE INTO demand_domains (domain, reason, hits, first_seen_at, last_seen_at, state) VALUES (?, 'not-in-index', ?, 1, 1, 'pending')").bind(`lim-${i}.com`, 8_000_000 + i));
    }
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
    const ok = await handleRequest(new Request(`${ORIGIN}/submit/demand.ndjson`, { headers: { Authorization: `Bearer ${token}` } }), withToken);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toContain("no-store");
    expect(ok.headers.get("Content-Type")).toContain("ndjson");
    const lines = (await ok.text()).trim().split("\n");
    expect(lines).toHaveLength(DEMAND_READ_LIMIT);
    const parsed = lines.map((l) => JSON.parse(l) as { domain: string; hits: number; note?: string });
    expect(parsed[0]?.domain).toBe("lim-200.com");
    expect(parsed.some((r) => r.domain === "lim-0.com")).toBe(false);
    expect(parsed.every((r) => r.note === undefined)).toBe(true);
    expect(planEdgeCache(new Request(`${ORIGIN}/submit/demand.ndjson`), e as unknown as { KM_EDGE_CACHE?: string })).toBeNull();
    const pulled = await readDemandQueue(env.DB);
    expect(pulled.length).toBeLessThanOrEqual(DEMAND_READ_LIMIT);
  });
});

describe("POST /mcp body cap", () => {
  it("rejects an oversized body and still accepts a submit_review-sized envelope", async () => {
    const big = "x".repeat(MCP_BODY_MAX + 8);
    const over = await handleRequest(new Request(`${ORIGIN}/mcp`, { method: "POST", body: big, headers: { "Content-Type": "application/json" } }), e);
    expect(over.status).toBe(413);
    const event = { kind: 422, content: "y".repeat(REVIEW_LIMITS.maxContent), tags: [["r", "store.google.com"]], pubkey: "ab".repeat(32), id: "cd".repeat(32), sig: "ef".repeat(64), created_at: 1 };
    const wrapped = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_review", arguments: { event } } });
    expect(wrapped.length).toBeLessThan(MCP_BODY_MAX);
    const ok = await handleRequest(new Request(`${ORIGIN}/mcp`, { method: "POST", body: wrapped, headers: { "Content-Type": "application/json" } }), e);
    expect(ok.status).not.toBe(413);
    const parsed = await ok.json<{ error?: { code: number }; result?: { isError?: boolean } }>();
    expect(parsed.error?.code === -32700).toBe(false);
  });
});
