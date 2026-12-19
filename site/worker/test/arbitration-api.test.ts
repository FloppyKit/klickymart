/** GO-KM-ARB-2: stateless verify, MCP gating, cache isolation, operator exclusion, fulfiller anti-echo. */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import wranglerToml from "../../wrangler.toml?raw";
import facilitateSrc from "../src/facilitate.ts?raw";
import { handleRequest, type Env } from "../src/router";
import { createMcpHandler } from "../src/mcp";
import { CACHED_MCP_TOOLS, planEdgeCache } from "../src/edge-cache";
import { facilitate, FACILITATOR_PUBKEY } from "../src/facilitate";
import { facProof } from "./helpers/fac-proof";
import { DEFAULT_CRAWLER_PUBKEY_HEX } from "../src/crawler-pubkey";
import { nostrEventId } from "../src/nostr-verify";
import { ARBITRATION_DISCLAIMER, excludedOperatorPubkeys, verifyArbitrationHttp } from "../src/arbitration";

const O = "https://klickymart.com";
const e = env as unknown as Env;
const HEX64 = /^[0-9a-f]{64}$/;

function key() {
  const sk = secp.utils.randomSecretKey();
  return { sk, pk: bytesToHex(secp.schnorr.getPublicKey(sk)) };
}
function sign(k: { sk: Uint8Array; pk: string }, kind: number, tags: string[][], content: string, created_at: number) {
  const base = { pubkey: k.pk, created_at, kind, tags, content };
  const id = nostrEventId(base);
  return { ...base, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), k.sk)) };
}
const profileBody = JSON.stringify({
  name: "Ada Arbiter",
  summary: "Ruling-only notes for local trades.",
  rails: ["ruling-only"],
  fee_policy: "display only, unenforced",
  sla_hours: 24,
});

function thread(opts: { filer: "requester" | "fulfiller"; directed: boolean }) {
  const alice = key();
  const bob = key();
  const ada = key();
  const card = sign(ada, 30424, [["d", "ada"], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"]], profileBody, 100);
  const pin = ["arbiter", ada.pk, "ruling-only", "ada", card.id];
  const needTags = opts.directed ? [["p", bob.pk], pin] : [pin];
  const n = sign(alice, 420, needTags, "need two cables", 200);
  const f = sign(bob, 421, [["e", n.id, "", "need"], ["p", alice.pk], pin], "shipped", 300);
  const filer = opts.filer === "requester" ? alice : bob;
  const d = sign(filer, 1424, [
    ["e", n.id, "", "need"],
    ["e", f.id, "", "fulfillment"],
    ["p", ada.pk, "", "arbiter"],
    ["stage", "escalated"],
    ["reason", "non_delivery"],
    ["L", "klickymart"],
    ["l", "dispute", "klickymart"],
  ], "box was empty xyz", 400);
  const r = sign(ada, 1425, [
    ["e", n.id, "", "need"],
    ["e", f.id, "", "fulfillment"],
    ["e", d.id, "", "dispute"],
    ["p", alice.pk, "", "requester"],
    ["p", bob.pk, "", "fulfiller"],
    ["rail", "ruling-only"],
    ["verdict", "requester"],
    ["L", "klickymart"],
    ["l", "arbiter-ruling", "klickymart"],
  ], "Goods were not as agreed.", 500);
  return { alice, bob, ada, events: [n, f, d, r, card], disputeText: "box was empty xyz" };
}

const post = (body: string, extra: Partial<Env> = {}) => handleRequest(new Request(`${O}/arbitration/verify`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: O },
  body,
}), { ...e, ...extra });

const noStore = (res: Response) => {
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
  expect(res.headers.get("Vary")).toBe("Origin");
};

describe("GO-KM-ARB-2 stateless verify and MCP", () => {
  it("keeps KM_ARBITRATION_ENABLED off in both wrangler var blocks until dogfood", () => {
    expect(wranglerToml.match(/KM_ARBITRATION_ENABLED = "0"/g)?.length).toBe(2);
    expect(wranglerToml).toContain("Stays OFF until Matt dogfoods and flips it ON");
    expect(wranglerToml).not.toMatch(/KM_ARBITRATION_ENABLED\s*=\s*"1"/);
  });

  it("is uncached and omitted from CACHED_MCP_TOOLS", () => {
    expect(planEdgeCache(new Request(`${O}/arbitration/verify`, { method: "POST" }), { KM_EDGE_CACHE: "on" })).toBeNull();
    expect(CACHED_MCP_TOOLS).not.toContain("verify_arbitration_thread");
    expect(CACHED_MCP_TOOLS).not.toContain("build_arbitration_event");
  });

  it("stays 404 and keeps the live MCP catalog at 15 tools when the flag is off or unset", async () => {
    const off = await post(JSON.stringify({ events: [{ id: "aa".repeat(32) }] }));
    expect(off.status).toBe(404);
    expect(await off.json()).toEqual({ error: "arbitration_disabled" });
    noStore(off);
    const unset = await handleRequest(new Request(`${O}/arbitration/verify`, { method: "POST", body: "{}" }), { ...e, KM_ARBITRATION_ENABLED: undefined });
    expect(unset.status).toBe(404);

    const listed = await handleRequest(new Request(`${O}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }), e);
    const names = ((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toHaveLength(15);
    expect(names).not.toContain("verify_arbitration_thread");
    expect(names).not.toContain("build_arbitration_event");
    expect(names).not.toContain("watch_item");

    for (const name of ["verify_arbitration_thread", "build_arbitration_event"]) {
      const call = await handleRequest(new Request(`${O}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } }),
      }), e);
      const body = await call.json() as { error?: { code: number; message: string } };
      expect(body.error?.code).toBe(-32601);
      expect(body.error?.message).toBe("arbitration_disabled");
      expect(call.headers.get("Cache-Control")).toBe("private, no-store");
      expect(call.headers.get("CDN-Cache-Control")).toBe("no-store");
    }

    const handler = createMcpHandler({ runQuery: async () => ({ body: { items: [] }, filter_ms: 0 }), getRecord: async () => null });
    const direct = await handler("tools/call", { name: "verify_arbitration_thread", arguments: { events: [] } }, 3);
    expect(direct.error).toEqual({ code: -32601, message: "arbitration_disabled" });
    expect((await handler("tools/list", {}, 4)).result).toMatchObject({ tools: expect.any(Array) });
    expect(((await handler("tools/list", {}, 5)).result as { tools: unknown[] }).tools).toHaveLength(15);
  });

  it("rejects oversized bodies, too many events, and secret material before signature work", async () => {
    const on = { KM_ARBITRATION_ENABLED: "1" };
    const huge = await post("x".repeat(32 * 1024 + 1), on);
    expect(huge.status).toBe(413);
    expect((await huge.json() as { error: string }).error).toBe("too_large");
    noStore(huge);

    const many = await post(JSON.stringify({ events: Array.from({ length: 17 }, () => ({ id: "ab".repeat(32), kind: 1 })) }), on);
    expect(many.status).toBe(400);
    const manyBody = await many.json() as { error: string; invalid_signature_ids?: string[] };
    expect(manyBody.error).toBe("too_many_events");
    expect(manyBody.invalid_signature_ids).toBeUndefined();
    noStore(many);

    const secret = await post(JSON.stringify({ events: [{ content: "prefix nsec1abc" }] }), on);
    expect(secret.status).toBe(400);
    expect((await secret.json() as { error: string }).error).toBe("secret_sent");
    noStore(secret);

    const field = await post(JSON.stringify({ events: [{ privkey: "nope" }] }), on);
    expect(field.status).toBe(400);
    expect((await field.json() as { error: string }).error).toBe("secret_sent");

    const disabledHuge = await post("x".repeat(32 * 1024 + 1));
    expect(disabledHuge.status).toBe(404);
    expect(await disabledHuge.json()).toEqual({ error: "arbitration_disabled" });
  });

  it("fails closed on rate-limit store errors and returns 503 in production when SUBMIT_SALT is missing", async () => {
    const salty = await post(JSON.stringify({ events: [{ id: "cd".repeat(32) }] }), {
      KM_ARBITRATION_ENABLED: "1",
      SUBMIT_SALT: "",
      ENVIRONMENT: "production",
    });
    expect(salty.status).toBe(503);
    expect((await salty.json() as { error: string }).error).toBe("not_configured");
    noStore(salty);

    const real = env.DB as D1Database;
    const broken = {
      prepare(sql: string) {
        if (sql.includes("rate_limits")) throw new Error("store down");
        return real.prepare(sql);
      },
    } as unknown as D1Database;
    const down = await handleRequest(new Request(`${O}/arbitration/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: [{ id: "ee".repeat(32) }] }),
    }), { ...e, KM_ARBITRATION_ENABLED: "1", DB: broken });
    expect(down.status).toBe(503);
    expect((await down.json() as { error: string }).error).toBe("unavailable");
    noStore(down);

    const direct = await verifyArbitrationHttp(JSON.stringify({ events: [{ id: "11".repeat(32) }] }), {
      db: { prepare() { throw new Error("down"); } } as unknown as D1Database,
      salt: "test-only-submit-salt",
      ip: "203.0.113.8",
      productionSaltMissing: false,
      excludedOperatorPubkeys: excludedOperatorPubkeys(e),
    });
    expect(direct.status).toBe(503);
    expect(direct.body.error).toBe("unavailable");
  });

  it("refuses operator keys, fulfiller arbiter echo, and never puts an arbiter tag on a facilitated 421", async () => {
    const excluded = excludedOperatorPubkeys(e);
    expect(excluded).toContain(FACILITATOR_PUBKEY);
    expect(excluded).toContain(DEFAULT_CRAWLER_PUBKEY_HEX);
    expect(excluded.every((k) => HEX64.test(k))).toBe(true);

    const pin = "ab".repeat(32);
    const base = { type: "arbiter_tag", slug: "ada", pinned_profile_event_id: pin, rail: "ruling-only" };
    const mcp = (args: Record<string, unknown>) => handleRequest(new Request(`${O}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "build_arbitration_event", arguments: args } }),
    }), { ...e, KM_ARBITRATION_ENABLED: "1" });

    const op = await mcp({ ...base, role: "requester", arbiter_pubkey: FACILITATOR_PUBKEY });
    const opBody = ((await op.json()) as { result: { structuredContent: { error: string } } }).result.structuredContent;
    expect(opBody.error).toBe("operator_key");

    const crawl = await mcp({ ...base, role: "fulfiller", arbiter_pubkey: DEFAULT_CRAWLER_PUBKEY_HEX, fulfiller_trusted_arbiters: [DEFAULT_CRAWLER_PUBKEY_HEX] });
    expect(((await crawl.json()) as { result: { structuredContent: { error: string } } }).result.structuredContent.error).toBe("operator_key");

    const stranger = key().pk;
    const echo = await mcp({ ...base, role: "fulfiller", arbiter_pubkey: stranger });
    expect(((await echo.json()) as { result: { structuredContent: { error: string } } }).result.structuredContent.error).toBe("arbiter_not_in_fulfiller_trust_list");

    const override = await mcp({ ...base, role: "fulfiller", arbiter_pubkey: stranger, explicit_untrusted_override: true });
    const warned = ((await override.json()) as { result: { structuredContent: { ok: boolean; warning?: string; arbiter_tag?: string[]; signed_by_worker: boolean } } }).result.structuredContent;
    expect(warned.ok).toBe(true);
    expect(warned.signed_by_worker).toBe(false);
    expect(warned.warning).toMatch(/WARNING: explicit_untrusted_override/);
    expect(warned.arbiter_tag).toEqual(["arbiter", stranger, "ruling-only", "ada", pin]);

    const plain = await mcp({ ...base, role: "requester", arbiter_pubkey: stranger, evidence: "the package photo shows a cracked case" });
    expect(((await plain.json()) as { result: { structuredContent: { error: string } } }).result.structuredContent.error).toBe("raw_evidence");

    expect(facilitateSrc).not.toContain('["arbiter"');
    const facilitated = await facilitate(
      { DB: env.DB, KV: env.KV, FACILITATOR_SK_HEX: bytesToHex(secp.utils.randomSecretKey()), SUBMIT_SALT: "test-only-submit-salt" },
      { domain: "store.google.com", agent_pubkey: key().pk, proof: facProof() },
      (d) => d === "store.google.com",
      "203.0.113.9",
    );
    expect(facilitated.status).toBe(200);
    const tags = (facilitated.body.event as { tags: string[][] }).tags;
    expect(tags.some((t) => t[0] === "arbiter")).toBe(false);
    expect(tags).toContainEqual(["role", "facilitator"]);
  });

  it("verifies a real BIP-340 thread, strips 1424 content, and surfaces bound separately from status", async () => {
    const ruled = thread({ filer: "requester", directed: true });
    const badId = "cd".repeat(32);
    const events = [...ruled.events, { id: badId, pubkey: ruled.ada.pk, kind: 1, created_at: 9, tags: [], content: "", sig: "ab".repeat(64) }];
    const res = await post(JSON.stringify({ events }), { KM_ARBITRATION_ENABLED: "1" });
    expect(res.status).toBe(200);
    noStore(res);
    const body = await res.json() as {
      ok: boolean; bound: boolean; error: string | null; status: string; disclaimer: string;
      invalid_signature_ids: string[]; disputes: { content?: string; evidence_hashes: string[] }[];
      canonical_ruling: { verdict: string } | null;
    };
    expect(body.ok).toBe(true);
    expect(body.bound).toBe(true);
    expect(body.error).toBeNull();
    expect(body.status).toBe("ruled");
    expect(body.canonical_ruling?.verdict).toBe("requester");
    expect(body.invalid_signature_ids).toEqual([badId]);
    expect(body.disclaimer).toBe(ARBITRATION_DISCLAIMER);
    expect(JSON.stringify(body)).not.toContain(ruled.disputeText);
    expect(JSON.stringify(body)).not.toContain("trusted_by_viewer");
    expect(body.disputes.every((d) => !("content" in d))).toBe(true);

    const echo = thread({ filer: "fulfiller", directed: false });
    const unbound = await post(JSON.stringify({ events: echo.events }), { KM_ARBITRATION_ENABLED: "1" });
    const u = await unbound.json() as { bound: boolean; status: string; error: string | null };
    expect(u.status).toBe("escalated");
    expect(u.bound).toBe(false);
    expect(u.error).toBe("no_requester_consent");

    const blocked = await post(JSON.stringify({ events: ruled.events }), { KM_ARBITRATION_ENABLED: "1", CRAWLER_PUBKEY_HEX: ruled.ada.pk });
    const b = await blocked.json() as { bound: boolean; error: string | null };
    expect(b.bound).toBe(false);
    expect(b.error).toBe("operator_key");

    const listed = await handleRequest(new Request(`${O}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }), { ...e, KM_ARBITRATION_ENABLED: "1" });
    const listedBody = await listed.json() as { result: { tools: { name: string; description?: string }[] } };
    const names = listedBody.result.tools.map((t) => t.name);
    expect(names).toHaveLength(17);
    expect(names).toContain("verify_arbitration_thread");
    expect(names).toContain("build_arbitration_event");
    expect(names).not.toContain("watch_item");
    const ruling = listedBody.result.tools.find((t) => t.name === "build_arbitration_event");
    expect(ruling?.description).toMatch(/MUST NEVER sign a 1425/);

    const viaMcp = await handleRequest(new Request(`${O}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "verify_arbitration_thread", arguments: { events: ruled.events } } }),
    }), { ...e, KM_ARBITRATION_ENABLED: "1" });
    expect(viaMcp.headers.get("Cache-Control")).toBe("private, no-store");
    expect(viaMcp.headers.get("CDN-Cache-Control")).toBe("no-store");
    const mcpBody = ((await viaMcp.json()) as { result: { structuredContent: { bound: boolean; error: string | null; status: string } } }).result.structuredContent;
    expect(mcpBody.bound).toBe(true);
    expect(mcpBody.error).toBeNull();
    expect(mcpBody.status).toBe("ruled");
  });
});
