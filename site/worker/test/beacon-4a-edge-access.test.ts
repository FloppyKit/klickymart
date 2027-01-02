/** GO-KM-BEACON-4A Phase 3A: throwaway keys hit salted-IP and global caps (429 / MCP rate-limit error, never 400),
 *  productionSaltMissing fails closed, and the three discovery cards are not "Read-only". */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { handleRequest, type Env, liveCatalogLimitKeys, LIVE_CATALOG_LIMITS } from "../src/router";
import { nostrEventId } from "../src/nostr-verify";
import { ipHash } from "../src/submissions";
import { followsSubmitLimits, stallSubmitLimits, STALL_RATE, FOLLOWS_RATE, type SaltLimitCtx } from "../src/stall";
import { offerSubmitLimits, OFFER_RATE } from "../src/offer";
import { reviewIpLimit, REVIEW_IP_PER_DAY, REVIEW_LIMITS } from "../src/reviews";
import { recheck, recheckIpLimit, RECHECK_IP_PER_HOUR } from "../src/recheck";
import { NOSTR_KIND_ACCEPTANCE } from "../src/nostr-kinds";

const O = "https://example.com";
const SALT = "test-only-submit-salt";
const D = "store.google.com";
const A = "31420:" + "a".repeat(64) + ":" + D;
const e = env as unknown as Env;

function sign(kind: number, tags: string[][], content: string, sk = secp.utils.randomSecretKey(), created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  const ev = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}
type Sk = ReturnType<typeof secp.utils.randomSecretKey>;
const pkOf = (sk: Sk) => bytesToHex(secp.schnorr.getPublicKey(sk));
const STALL = { name: "Rosa's tamales", offer: "A dozen tamales", place: "5th and Main", when: "Tuesdays", pay: "rosa@getalby.com", country: "us" };
const card = (sk: Sk, d = "tuesdays") => sign(30420, [["d", d]], JSON.stringify(STALL), sk);
const offer = (sk: Sk, stallD: string, itemD: string) => sign(30421, [["d", itemD], ["a", `30420:${pkOf(sk)}:${stallD}`]], JSON.stringify({ name: "Tamales", price: "$18", category: "toys-games" }), sk);
const follows = (sk: Sk, pubs: string[]) => sign(3, pubs.map((p) => ["p", p]), "", sk);
const review = (sk = secp.utils.randomSecretKey()) => sign(NOSTR_KIND_ACCEPTANCE, [["a", A], ["r", D], ["rating", "4", "5"], ["attempt", "checkout"]], "legacy review", sk);
const experience = (sk = secp.utils.randomSecretKey()) => sign(NOSTR_KIND_ACCEPTANCE, [["r", D], ["basis", "visit"], ["depth", "checkout"], ["rating", "4", "5"]], "structured note " + Math.random(), sk);

const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
async function fill(k: string, n: number) {
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  await env.DB.prepare("INSERT INTO rate_limits (k, n, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n, exp = excluded.exp").bind(k, n, exp).run();
}
async function clearKeys(keys: string[]) {
  for (const k of keys) await env.DB.prepare("DELETE FROM rate_limits WHERE k = ?").bind(k).run();
}

function http(path: string, body: unknown, ip: string, envOver: Partial<Env> = {}) {
  return handleRequest(new Request(O + path, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  }), { ...e, ...envOver });
}
function mcp(name: string, args: Record<string, unknown>, ip: string, envOver: Partial<Env> = {}) {
  return http("/mcp", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, ip, envOver);
}
const errCode = (b: Record<string, unknown>) => String((b.error as { code?: string } | undefined)?.code ?? "");

describe("GO-KM-BEACON-4A salted-IP and global caps", () => {
  it("submit_stall: throwaway keys hit salted-IP and global caps on HTTP and MCP, with no card write", async () => {
    const ip = "198.51.100.41";
    const now = Date.now();
    const bucket = ipHash(ip, SALT, now)!;
    const ipKey = stallSubmitLimits(bucket, "ab".repeat(32), now)[0]!;
    const gKey = stallSubmitLimits(null, "ab".repeat(32), now).find((l) => l.k.includes(":g:"))!;
    const before = await count("stall_cards");
    await fill(ipKey.k, ipKey.limit);
    try {
      const sk = secp.utils.randomSecretKey();
      const httpRes = await http("/local", { event: card(sk, "cap-stall") }, ip);
      expect(httpRes.status).toBe(429);
      expect(httpRes.headers.get("Retry-After")).toBe("3600");
      expect(errCode(await httpRes.json())).toBe("rate_limited");
      const call = await (await mcp("submit_stall", { event: card(secp.utils.randomSecretKey(), "cap-stall-mcp") }, ip)).json<{ error?: { code: number }; result?: { isError?: boolean; structuredContent?: { error?: { code: string } } } }>();
      expect(call.error?.code).not.toBe(-32602);
      expect(call.result?.isError).toBe(true);
      expect(call.result?.structuredContent?.error?.code).toBe("rate_limited");
      expect(await count("stall_cards")).toBe(before);
    } finally { await clearKeys([ipKey.k]); }

    await fill(gKey.k, gKey.limit);
    try {
      const other = "198.51.100.42";
      const res = await http("/local", { event: card(secp.utils.randomSecretKey(), "global-stall") }, other);
      expect(res.status).toBe(429);
      expect(errCode(await res.json())).toBe("rate_limited");
      expect(await count("stall_cards")).toBe(before);
    } finally { await clearKeys([gKey.k]); }
    expect(STALL_RATE.perIpPerDay).toBeGreaterThan(0);
  });

  it("submit_offer: a new stall and a new key still hit the salted-IP cap, and no offer row is written", async () => {
    const ip = "198.51.100.43";
    const owner = secp.utils.randomSecretKey();
    const stall = await http("/local", { event: card(owner, "offer-stall") }, "198.51.100.44");
    expect(stall.status).toBe(200);
    const before = await count("stall_offers");
    const now = Date.now();
    const bucket = ipHash(ip, SALT, now)!;
    const ipKey = offerSubmitLimits(bucket, pkOf(owner), now)[0]!;
    const gKey = offerSubmitLimits(null, pkOf(owner), now).find((l) => l.k.includes(":g:"))!;
    await fill(ipKey.k, ipKey.limit);
    try {
      const thrown = secp.utils.randomSecretKey();
      expect((await http("/local", { event: card(thrown, "throwaway-stall") }, ip)).status).toBe(200);
      const refused = await http("/local/offer", { event: offer(thrown, "throwaway-stall", "item-1") }, ip);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("Retry-After")).toBe("3600");
      expect(errCode(await refused.json())).toBe("rate_limited");
      const call = await (await mcp("submit_offer", { event: offer(thrown, "throwaway-stall", "item-2") }, ip)).json<{ result?: { isError?: boolean; structuredContent?: { error?: { code: string } } } }>();
      expect(call.result?.isError).toBe(true);
      expect(call.result?.structuredContent?.error?.code).toBe("rate_limited");
      expect(await count("stall_offers")).toBe(before);
    } finally { await clearKeys([ipKey.k]); }

    await fill(gKey.k, gKey.limit);
    try {
      const res = await http("/local/offer", { event: offer(owner, "offer-stall", "global-item") }, "198.51.100.45");
      expect(res.status).toBe(429);
      expect(await count("stall_offers")).toBe(before);
    } finally { await clearKeys([gKey.k]); }
    expect(OFFER_RATE.globalPerDay).toBeGreaterThan(OFFER_RATE.perPubkeyPerDay);
  });

  it("submitStallFollows: salted-IP and global caps refuse before a follow row is written", async () => {
    const ip = "198.51.100.46";
    const now = Date.now();
    const bucket = ipHash(ip, SALT, now)!;
    const ipKey = followsSubmitLimits(bucket, "ab".repeat(32), now)[0]!;
    const gKey = followsSubmitLimits(null, "cd".repeat(32), now).find((l) => l.k.includes(":g:"))!;
    const before = await count("stall_follows");
    const pubs = ["ab".repeat(32)];
    await fill(ipKey.k, ipKey.limit);
    try {
      const res = await http("/local/follows", { event: follows(secp.utils.randomSecretKey(), pubs) }, ip);
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("3600");
      expect(errCode(await res.json())).toBe("rate_limited");
      expect(await count("stall_follows")).toBe(before);
    } finally { await clearKeys([ipKey.k]); }
    await fill(gKey.k, gKey.limit);
    try {
      const res = await http("/local/follows", { event: follows(secp.utils.randomSecretKey(), pubs) }, "198.51.100.47");
      expect(res.status).toBe(429);
      expect(await count("stall_follows")).toBe(before);
    } finally { await clearKeys([gKey.k]); }
    expect(FOLLOWS_RATE.perIpPerDay).toBeGreaterThan(0);
  });

  it("both submit_review branches: throwaway keys hit salted-IP and global caps, HTTP and MCP, with no row written", async () => {
    const ip = "198.51.100.48";
    const now = Date.now();
    const ipKey = reviewIpLimit(ip, SALT, now);
    const day = new Date(now).toISOString().slice(0, 10);
    const gKey = `rv:g:${day}`;
    const beforeR = await count("reviews");
    const beforeE = await count("experiences");
    await fill(ipKey.k, ipKey.limit);
    try {
      const legacy = await http("/reviews", review(), ip);
      expect(legacy.status).toBe(429);
      expect(legacy.headers.get("Retry-After")).toBe("3600");
      expect(errCode(await legacy.json())).toBe("rate_limited");
      const structured = await http("/reviews", experience(), ip);
      expect(structured.status).toBe(429);
      expect(errCode(await structured.json())).toBe("rate_limited");
      const call = await (await mcp("submit_review", { event: experience() }, ip)).json<{ result?: { isError?: boolean; structuredContent?: { error?: { code: string } } } }>();
      expect(call.result?.isError).toBe(true);
      expect(call.result?.structuredContent?.error?.code).toBe("rate_limited");
      expect(await count("reviews")).toBe(beforeR);
      expect(await count("experiences")).toBe(beforeE);
    } finally { await clearKeys([ipKey.k]); }

    await fill(gKey, REVIEW_LIMITS.globalPerDay);
    try {
      const other = "198.51.100.49";
      const legacy = await http("/reviews", review(), other);
      expect(legacy.status).toBe(429);
      const structured = await http("/reviews", experience(), other);
      expect(structured.status).toBe(429);
      expect(await count("reviews")).toBe(beforeR);
      expect(await count("experiences")).toBe(beforeE);
    } finally { await clearKeys([gKey]); }
    expect(REVIEW_IP_PER_DAY).toBeGreaterThan(REVIEW_LIMITS.perPubkeyPerDay);
  });

  it("recheck_domain: salted-IP cap is 429 on HTTP and a rate-limit error on MCP, with no fetch and no rechecks insert", async () => {
    const ip = "198.51.100.50";
    const nowS = Math.floor(Date.now() / 1000);
    const ipKey = recheckIpLimit(ip, SALT, nowS);
    const before = await count("rechecks");
    let fetches = 0;
    const fetcher = (async () => { fetches++; return new Response("ok", { status: 200 }); }) as unknown as typeof fetch;
    await fill(ipKey.k, ipKey.limit);
    try {
      const ctx: SaltLimitCtx = { salt: SALT, ip, productionSaltMissing: false };
      const direct = await recheck(env.DB, D, nowS, fetcher, ctx);
      expect(direct).toMatchObject({ refused: true, status: 429, error: "rate_limited" });
      expect(fetches).toBe(0);
      const httpRes = await handleRequest(new Request(`${O}/recheck?domain=${D}`, { headers: { "cf-connecting-ip": ip } }), e);
      expect(httpRes.status).toBe(429);
      expect(httpRes.headers.get("Retry-After")).toBe("3600");
      expect(errCode(await httpRes.json())).toBe("rate_limited");
      const call = await (await mcp("recheck_domain", { domain: D }, ip)).json<{ error?: { code: number; data?: { code: string } } }>();
      expect(call.error?.code).toBe(-32029);
      expect(call.error?.code).not.toBe(-32602);
      expect(call.error?.data?.code).toBe("rate_limited");
      expect(await count("rechecks")).toBe(before);
    } finally { await clearKeys([ipKey.k]); }
    expect(RECHECK_IP_PER_HOUR).toBe(10);
  });

  it("live:true offers and landed return 429, never 400, and do not call Shopify or queue domains", async () => {
    const ip = "198.51.100.51";
    const now = Date.now();
    const bucket = ipHash(ip, SALT, now)!;
    const keys = liveCatalogLimitKeys(bucket, now);
    const before = await count("live_seen_domains");
    let catalogCalls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (String(url).includes("catalog.shopify.com")) catalogCalls++;
      return orig(input, init);
    }) as typeof fetch;
    const on = { ...e, KM_CRAWL_QUEUE: "on" };
    await fill(keys[0]!.k, keys[0]!.limit);
    try {
      const offers = await handleRequest(new Request(`${O}/offers?q=headphones&live=1`, { headers: { "cf-connecting-ip": ip } }), on);
      expect(offers.status).toBe(429);
      expect(offers.status).not.toBe(400);
      expect(offers.headers.get("Retry-After")).toBe("3600");
      expect(errCode(await offers.json())).toBe("rate_limited");
      const landed = await handleRequest(new Request(`${O}/landed?zip=10001&q=headphones&live=1`, { headers: { "cf-connecting-ip": ip } }), on);
      expect(landed.status).toBe(429);
      expect(landed.status).not.toBe(400);
      const find = await (await mcp("find_offers", { q: "headphones", live: true }, ip, on)).json<{ error?: { code: number; data?: { code: string } } }>();
      expect(find.error?.code).toBe(-32029);
      expect(find.error?.data?.code).toBe("rate_limited");
      const price = await (await mcp("get_landed_price", { zip: "10001", q: "headphones", live: true }, ip, on)).json<{ error?: { code: number; data?: { code: string } } }>();
      expect(price.error?.code).toBe(-32029);
      expect(price.error?.code).not.toBe(-32602);
      expect(catalogCalls).toBe(0);
      expect(await count("live_seen_domains")).toBe(before);
      await clearKeys([keys[0]!.k]);
      const gKey = liveCatalogLimitKeys(null, now).find((l) => l.k.includes(":g:"))!;
      await fill(gKey.k, gKey.limit);
      keys.push(gKey);
      const globalHit = await handleRequest(new Request(`${O}/offers?q=headphones&live=1`, { headers: { "cf-connecting-ip": "198.51.100.61" } }), on);
      expect(globalHit.status).toBe(429);
      expect(errCode(await globalHit.json())).toBe("rate_limited");
      expect(catalogCalls).toBe(0);
    } finally {
      globalThis.fetch = orig;
      await clearKeys(keys.map((l) => l.k));
    }
    expect(LIVE_CATALOG_LIMITS.perIpPerDay).toBeGreaterThan(0);
  });

  it("productionSaltMissing fails closed on every new limiter, with no write and no fetch", async () => {
    const prod = { ...e, ENVIRONMENT: "production" as const, SUBMIT_SALT: undefined };
    const ip = "198.51.100.52";
    const before = {
      stalls: await count("stall_cards"),
      offers: await count("stall_offers"),
      follows: await count("stall_follows"),
      reviews: await count("reviews"),
      experiences: await count("experiences"),
      rechecks: await count("rechecks"),
    };
    let fetches = 0;
    const fetcher = (async () => { fetches++; return new Response("no", { status: 200 }); }) as unknown as typeof fetch;
    const direct = await recheck(env.DB, D, Math.floor(Date.now() / 1000), fetcher, { salt: "", ip, productionSaltMissing: true });
    expect(direct).toMatchObject({ refused: true, status: 503, error: "not_configured" });
    expect(fetches).toBe(0);

    const paths: [string, unknown][] = [
      ["/local", { event: card(secp.utils.randomSecretKey(), "salt-stall") }],
      ["/local/offer", { event: offer(secp.utils.randomSecretKey(), "salt-stall", "salt-item") }],
      ["/local/follows", { event: follows(secp.utils.randomSecretKey(), ["ab".repeat(32)]) }],
      ["/reviews", review()],
      ["/reviews", experience()],
    ];
    for (const [path, body] of paths) {
      const res = await http(path, body, ip, prod);
      expect(res.status, path).toBe(503);
      expect(errCode(await res.json())).toBe("not_configured");
    }
    for (const [name, args] of [
      ["submit_stall", { event: card(secp.utils.randomSecretKey(), "salt-mcp") }],
      ["submit_offer", { event: offer(secp.utils.randomSecretKey(), "salt-mcp", "x") }],
      ["submit_review", { event: experience() }],
      ["recheck_domain", { domain: D }],
      ["find_offers", { q: "headphones", live: true }],
      ["get_landed_price", { zip: "10001", q: "headphones", live: true }],
    ] as const) {
      const res = await mcp(name, args, ip, prod);
      expect(res.status, name).not.toBe(400);
      const j = await res.json<{ error?: { code: number; data?: { code: string } }; result?: { isError?: boolean; structuredContent?: { error?: { code: string } } } }>();
      const code = j.error?.data?.code ?? j.result?.structuredContent?.error?.code;
      expect(code, name).toBe("not_configured");
      expect(j.error?.code).not.toBe(-32602);
    }
    const recheckHttp = await handleRequest(new Request(`${O}/recheck?domain=${D}`, { headers: { "cf-connecting-ip": ip } }), prod);
    expect(recheckHttp.status).toBe(503);
    const offers = await handleRequest(new Request(`${O}/offers?q=headphones&live=1`, { headers: { "cf-connecting-ip": ip } }), prod);
    expect(offers.status).toBe(503);
    expect(offers.status).not.toBe(400);
    expect(await count("stall_cards")).toBe(before.stalls);
    expect(await count("stall_offers")).toBe(before.offers);
    expect(await count("stall_follows")).toBe(before.follows);
    expect(await count("reviews")).toBe(before.reviews);
    expect(await count("experiences")).toBe(before.experiences);
    expect(await count("rechecks")).toBe(before.rechecks);
  });
});

describe("GO-KM-BEACON-4A discovery cards", () => {
  it("home, agent-card, and mcp server-card describe mixed read plus rate-limited write, not Read-only", async () => {
    const home = await (await handleRequest(new Request(`${O}/`, { headers: { Accept: "application/json" } }), e)).json<{ description: string }>();
    const agent = await (await handleRequest(new Request(`${O}/.well-known/agent-card.json`), e)).json<{ description: string }>();
    const server = await (await handleRequest(new Request(`${O}/.well-known/mcp/server-card.json`), e)).json<{ description: string }>();
    for (const card of [home, agent, server]) {
      expect(card.description).not.toMatch(/Read-only/);
      expect(card.description).toMatch(/Streamable HTTP/);
      expect(card.description).toMatch(/rate-limited/);
      expect(card.description).toMatch(/\/mcp/);
    }
  });
});
