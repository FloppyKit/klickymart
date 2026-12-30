/** GO-KM-SWARM-1: follow-set ingest, deterministic WoT /check, cache isolation, inert tls_proof. */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { handleRequest, type Env } from "../src/router";
import { nostrEventId } from "../src/nostr-verify";
import { buildFilters, ingestEvents, type IngestCtx } from "../src/relay-ingest";
import { planEdgeCache, setEdgeCacheEnabled } from "../src/edge-cache";
import { NIP_CRAWL_NAMESPACE } from "../src/nostr-kinds";
import { DEFAULT_CRAWLER_PUBKEY_HEX } from "../../../packages/core/src/trusted-crawlers";

const D = "store.google.com";
const e = env as unknown as Env;

function key() { return secp.utils.randomSecretKey(); }
function pkOf(sk: Uint8Array) { return bytesToHex(secp.schnorr.getPublicKey(sk)); }
function sign(sk: Uint8Array, kind: number, tags: string[][], content = "", created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = pkOf(sk);
  const base = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(base);
  return { ...base, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}
function post(path: string, body: unknown, ip = "203.0.113.10") {
  return handleRequest(new Request(`https://klickymart.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  }), e);
}
function get(path: string, ip = "203.0.113.20") {
  return handleRequest(new Request(`https://klickymart.com${path}`, { headers: { accept: "application/json", "cf-connecting-ip": ip } }), e);
}
function crawl(pubkey: string, created_at: number, content: Record<string, unknown>, idNibble: string, extraTags: string[][] = []) {
  const ev = {
    id: idNibble.repeat(64).slice(0, 64),
    pubkey,
    created_at,
    kind: 31420,
    tags: [["d", D], ["L", "klickymart"], ...extraTags],
    content: JSON.stringify({ d: D, v: "0.5", ts: content.ts ?? created_at, status: "crawled", ...content }),
    sig: "11".repeat(64),
  };
  return ev;
}
async function putRecord(ev: ReturnType<typeof crawl>) {
  await env.DB.prepare("INSERT OR REPLACE INTO site_records (pubkey,d,id,created_at,raw_json,relays) VALUES (?,?,?,?,?,?)")
    .bind(ev.pubkey, D, ev.id, ev.created_at, JSON.stringify(ev), "test").run();
}

describe("POST /submit/follow-set", () => {
  it("verifies BIP-340, stores under the signer, and rejects a bad sig, a future created_at, and >90 pubkeys", async () => {
    const sk = key();
    const now = Math.floor(Date.now() / 1000);
    const member = pkOf(key());
    const ev = sign(sk, 30000, [["d", "klickymart-scouts"], ["p", member], ["p", DEFAULT_CRAWLER_PUBKEY_HEX]], "", now);
    const ok = await post("/submit/follow-set", ev, "203.0.113.41");
    expect(ok.status).toBe(201);
    const body = await ok.json() as { stored: boolean; pubkey: string; coordinate: string; members: number };
    expect(body.stored).toBe(true);
    expect(body.pubkey).toBe(ev.pubkey);
    expect(body.members).toBe(2);
    expect(body.coordinate).toBe(`30000:${ev.pubkey}:klickymart-scouts`);
    const row = await env.DB.prepare("SELECT id, members_json FROM follow_sets WHERE pubkey = ? AND d = ?").bind(ev.pubkey, "klickymart-scouts").first<{ id: string; members_json: string }>();
    expect(row?.id).toBe(ev.id);
    expect(JSON.parse(row!.members_json)).toEqual([member, DEFAULT_CRAWLER_PUBKEY_HEX]);

    const bad = { ...ev, sig: "00".repeat(64) };
    expect((await post("/submit/follow-set", bad, "203.0.113.42")).status).toBe(400);
    const future = sign(sk, 30000, [["d", "klickymart-scouts"], ["p", member]], "", now + 700);
    expect((await post("/submit/follow-set", future, "203.0.113.43")).status).toBe(400);

    const tooMany = sign(sk, 30000, [["d", "too-many"], ...Array.from({ length: 91 }, (_, i) => ["p", (i + 1).toString(16).padStart(64, "0")])], "", now);
    const over = await post("/submit/follow-set", tooMany, "203.0.113.44");
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ error: { code: "too_many_pubkeys" } });
  });

  it("keeps the NIP-01 winner (newer created_at, else lower id) and rate-limits per IP", async () => {
    const sk = key();
    const pk = pkOf(sk);
    const member = pkOf(key());
    const older = sign(sk, 30000, [["d", "tie"], ["p", member]], "older", 1_700_000_000);
    const newer = sign(sk, 30000, [["d", "tie"], ["p", member], ["title", "newer"]], "newer", 1_700_000_100);
    expect((await post("/submit/follow-set", newer, "203.0.113.51")).status).toBe(201);
    const stale = await post("/submit/follow-set", older, "203.0.113.52");
    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({ stored: false });
    const row = await env.DB.prepare("SELECT id FROM follow_sets WHERE pubkey = ? AND d = ?").bind(pk, "tie").first<{ id: string }>();
    expect(row?.id).toBe(newer.id);

    const ip = "203.0.113.77";
    let last = 201;
    for (let i = 0; i < 10; i++) {
      const ev = sign(sk, 30000, [["d", `rl-${i}`], ["p", member]], String(i), 1_700_000_200 + i);
      last = (await post("/submit/follow-set", ev, ip)).status;
      expect(last).toBe(201);
    }
    const blocked = await post("/submit/follow-set", sign(sk, 30000, [["d", "rl-over"], ["p", member]], "x", 1_700_000_400), ip);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("cache-control")).toContain("no-store");
  });

  it("on equal created_at keeps the lower id and ignores a higher id", async () => {
    const sk = key();
    const pk = pkOf(sk);
    const member = pkOf(key());
    const ts = 1_700_000_500;
    const a = sign(sk, 30000, [["d", "eq-tie"], ["p", member], ["title", "a"]], "a", ts);
    const b = sign(sk, 30000, [["d", "eq-tie"], ["p", member], ["title", "b"]], "b", ts);
    const [low, high] = a.id < b.id ? [a, b] : [b, a];
    expect((await post("/submit/follow-set", high, "203.0.113.53")).status).toBe(201);
    const replaced = await post("/submit/follow-set", low, "203.0.113.54");
    expect(replaced.status).toBe(201);
    expect(await replaced.json()).toMatchObject({ stored: true });
    const kept = await post("/submit/follow-set", high, "203.0.113.55");
    expect(kept.status).toBe(200);
    expect(await kept.json()).toMatchObject({ stored: false });
    const row = await env.DB.prepare("SELECT id FROM follow_sets WHERE pubkey = ? AND d = ?").bind(pk, "eq-tie").first<{ id: string }>();
    expect(row?.id).toBe(low.id);
  });
});

describe("relay kind 30000", () => {
  it("subscribes only with #L klickymart and stores a labeled follow set without moving maxCreated", async () => {
    const filters = buildFilters({ domains: new Set([D]), ourPubkey: null }, 50);
    const follow = filters.filter((f) => Array.isArray(f.kinds) && (f.kinds as number[]).includes(30000));
    expect(follow).toEqual([{ kinds: [30000], "#L": [NIP_CRAWL_NAMESPACE], since: 50 }]);
    expect(filters.some((f) => Array.isArray(f.kinds) && (f.kinds as number[]).length === 1 && (f.kinds as number[])[0] === 30000 && !("#L" in f))).toBe(false);

    const sk = key();
    const now = Math.floor(Date.now() / 1000);
    const labeled = sign(sk, 30000, [["d", "klickymart-relay"], ["L", "klickymart"], ["p", pkOf(key())]], "", now);
    const bare = sign(sk, 30000, [["d", "klickymart-relay"], ["p", pkOf(key())]], "", now + 5);
    const ctx: IngestCtx = { domains: new Set([D]), ourPubkey: null, now: now * 1000 };
    const r = await ingestEvents(env.DB, [{ ev: labeled, relay: "wss://relay.klickymart.com" }, { ev: bare, relay: "wss://relay.klickymart.com" }], ctx);
    expect(r.accepted).toBe(1);
    expect(r.rejected).toBe(1);
    expect(r.maxCreated).toBe(0);
    const row = await env.DB.prepare("SELECT id FROM follow_sets WHERE pubkey = ? AND d = ?").bind(labeled.pubkey, "klickymart-relay").first<{ id: string }>();
    expect(row?.id).toBe(labeled.id);
    const ne = await env.DB.prepare("SELECT d FROM nostr_events WHERE id = ?").bind(labeled.id).first<{ d: string | null }>();
    expect(ne?.d ?? null).toBeNull();
  });
});

describe("GET /check?trust=", () => {
  const now = Math.floor(Date.now() / 1000);

  it("picks the highest-priority trusted crawler, ignores a newer sybil, reports conflicts, and isolates the edge cache", async () => {
    const scout = pkOf(key());
    const second = pkOf(key());
    const sybil = pkOf(key());
    await putRecord(crawl(scout, now - 100, { guest: true, co: 4, status: "crawled", checkout_map: { first_blocker: { kind: "none" } }, ts: now - 100 }, "a"));
    await putRecord(crawl(second, now - 10, { guest: false, co: 1, status: "error", checkout_map: { first_blocker: { kind: "login-wall" } }, ts: now - 10 }, "b"));
    await putRecord(crawl(sybil, now - 1, { guest: false, co: 0, status: "blocked-tos", ts: now - 1 }, "c"));
    const ip = "203.0.113.90";
    const trust = `${scout},${second}`;
    const res = await get(`/check?domain=${D}&trust=${encodeURIComponent(trust)}`, ip);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const body = await res.json() as { guest: boolean; co: number; status: string; swarm: { source: string; selected_author: string; selected_author_ts: number | null; selected_author_created_at: number | null; baseline_age_skew_s: number | null; conflict_detected: boolean; conflicting_fields: string[]; trust_source: string; trusted_authors_seen: number } };
    expect(body.swarm.source).toBe("swarm");
    expect(body.swarm.trust_source).toBe("explicit-pubkeys");
    expect(body.swarm.selected_author).toBe(scout);
    expect(body.swarm.selected_author_ts).toBe(now - 100);
    expect(typeof body.swarm.selected_author_created_at).toBe("number");
    expect(typeof body.swarm.baseline_age_skew_s).toBe("number");
    expect(body.guest).toBe(true);
    expect(body.co).toBe(4);
    expect(body.status).toBe("crawled");
    expect(body.swarm.trusted_authors_seen).toBe(2);
    expect(body.swarm.conflict_detected).toBe(true);
    expect(body.swarm.conflicting_fields).toEqual(expect.arrayContaining(["guest", "first_blocker", "co", "status"]));

    setEdgeCacheEnabled(true);
    try {
      const plainReq = new Request(`https://klickymart.com/check?domain=${D}`, { headers: { accept: "application/json" } });
      const trustReq = new Request(`https://klickymart.com/check?domain=${D}&trust=${trust}`, { headers: { accept: "application/json", "cf-connecting-ip": "203.0.113.91" } });
      expect(planEdgeCache(trustReq, { KM_EDGE_CACHE: "on" })).toBeNull();
      const before = await (await handleRequest(plainReq, e)).json() as { swarm?: unknown; guest: boolean | null };
      await handleRequest(trustReq, e);
      const after = await (await handleRequest(new Request(plainReq), e)).json() as { swarm?: unknown; guest: boolean | null };
      expect(before.swarm).toBeUndefined();
      expect(after.swarm).toBeUndefined();
      expect(after.guest).toBe(before.guest);
    } finally {
      setEdgeCacheEnabled(null);
    }
  });

  it("loads a 30000 coordinate, falls back to FloppyKit, and returns not-in-swarm when fallback=0", async () => {
    const owner = key();
    const scout = key();
    const nowS = Math.floor(Date.now() / 1000);
    const follow = sign(owner, 30000, [["d", "klickymart-wot"], ["p", pkOf(scout)], ["p", DEFAULT_CRAWLER_PUBKEY_HEX]], "", nowS);
    expect((await post("/submit/follow-set", follow, "203.0.113.61")).status).toBe(201);
    await putRecord(crawl(pkOf(scout), nowS - 20, { guest: false, co: 1, status: "crawled", ts: nowS - 20 }, "d"));
    const coord = `30000:${pkOf(owner)}:klickymart-wot`;
    const hit = await get(`/check?domain=${D}&trust=${encodeURIComponent(coord)}`, "203.0.113.62");
    const hitBody = await hit.json() as { swarm: { source: string; selected_author: string; trust_source: string }; guest: boolean };
    expect(hitBody.swarm.trust_source).toBe(coord);
    expect(hitBody.swarm.selected_author).toBe(pkOf(scout));
    expect(hitBody.swarm.source).toBe("swarm");
    expect(hitBody.guest).toBe(false);

    const missing = "ee".repeat(32);
    const fb = await get(`/check?domain=${D}&trust=${missing}`, "203.0.113.63");
    const fbBody = await fb.json() as { swarm: { source: string; selected_author: string | null; selected_author_ts: number | null; selected_author_created_at: number | null; baseline_age_skew_s: number | null }; verdict: string };
    expect(fbBody.swarm.source).toBe("floppykit-fallback");
    expect(fbBody.verdict).not.toBe("not-in-swarm");
    expect(fbBody.swarm.selected_author).toBeTruthy();
    expect(fbBody.swarm.selected_author_created_at).toBeNull();
    expect(fbBody.swarm.baseline_age_skew_s).toBe(0);

    const strict = await get(`/check?domain=${D}&trust=${missing}&fallback=0`, "203.0.113.64");
    const strictBody = await strict.json() as { verdict: string; agent_readiness: { ready: boolean; guest_confirmed: null }; swarm: { source: null; selected_author_ts: null; selected_author_created_at: null; baseline_age_skew_s: null } };
    expect(strict.status).toBe(200);
    expect(strictBody.verdict).toBe("not-in-swarm");
    expect(strictBody.swarm.selected_author_ts).toBeNull();
    expect(strictBody.swarm.selected_author_created_at).toBeNull();
    expect(strictBody.swarm.baseline_age_skew_s).toBeNull();
    expect(strictBody.agent_readiness.ready).toBe(false);
    expect(strictBody.agent_readiness.guest_confirmed).toBeNull();
    expect(strict.headers.get("cache-control")).toContain("no-store");

    const batch = await get(`/check?domains=${D},example.com&trust=${missing}`, "203.0.113.65");
    expect(batch.status).toBe(400);
    expect(batch.headers.get("cache-control")).toContain("no-store");
    expect(await batch.json()).toMatchObject({ error: { code: "bad_param", param: "domains" } });
    const batchFb = await get(`/check?domains=${D}&fallback=0`, "203.0.113.66");
    expect(batchFb.status).toBe(400);
  });

  it("skips a malformed or stale trusted record and does not let tls_proof change the winner", async () => {
    const good = pkOf(key());
    const bad = pkOf(key());
    const stale = pkOf(key());
    const nowS = Math.floor(Date.now() / 1000);
    const proof = ["tls_proof", "tlsn", "sha256:" + "ab".repeat(32)];
    await putRecord(crawl(bad, nowS - 5, { status: "not-a-status", guest: false, co: 0, ts: nowS - 5 }, "e", [proof]));
    await putRecord(crawl(good, nowS - 50, { guest: true, co: 3, status: "crawled", ts: nowS - 50 }, "f"));
    await putRecord(crawl(stale, nowS - 40 * 86400, { guest: false, co: 0, status: "error", ts: nowS - 40 * 86400 }, "9"));
    const res = await get(`/check?domain=${D}&trust=${bad},${good},${stale}`, "203.0.113.70");
    const body = await res.json() as { swarm: { selected_author: string; source: string; tls_proof?: { tls_proof_verified: boolean } }; guest: boolean };
    expect(body.swarm.selected_author).toBe(good);
    expect(body.guest).toBe(true);
    expect(body.swarm.source).toBe("swarm");
    expect(body.swarm.tls_proof).toBeUndefined();

    const onlyStale = await get(`/check?domain=${D}&trust=${stale}&fallback=0`, "203.0.113.71");
    expect((await onlyStale.json() as { verdict: string }).verdict).toBe("not-in-swarm");
  });

  it("threads trust through MCP check_domain and rejects a free-string trust", async () => {
    const scout = pkOf(key());
    const nowS = Math.floor(Date.now() / 1000);
    await putRecord(crawl(scout, nowS - 30, { guest: true, co: 2, status: "crawled", ts: nowS - 30 }, "7"));
    const call = await handleRequest(new Request("https://klickymart.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.80" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check_domain", arguments: { domain: D, trust: scout, fallback: "1" } } }),
    }), e);
    expect(call.headers.get("cache-control")).toContain("no-store");
    const j = await call.json() as { result: { structuredContent: { swarm: { selected_author: string; source: string } } } };
    expect(j.result.structuredContent.swarm.selected_author).toBe(scout);
    expect(j.result.structuredContent.swarm.source).toBe("swarm");

    const bad = await get("/check?domain=store.google.com&trust=default", "203.0.113.81");
    expect(bad.status).toBe(400);
    expect(bad.headers.get("cache-control")).toContain("no-store");
  });
});
