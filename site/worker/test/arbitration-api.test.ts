/** GO-KM-ARB-2: stateless verify, MCP gating, cache isolation, operator exclusion, fulfiller anti-echo. */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import wranglerToml from "../../wrangler.toml?raw";
import facilitateSrc from "../src/facilitate.ts?raw";
import { handleRequest, type Env } from "../src/router";
import { buildOpenApi, createMcpHandler } from "../src/mcp";
import { CACHED_MCP_TOOLS, planEdgeCache } from "../src/edge-cache";
import { facilitate, FACILITATOR_PUBKEY } from "../src/facilitate";
import { facProof } from "./helpers/fac-proof";
import { DEFAULT_CRAWLER_PUBKEY_HEX } from "../src/crawler-pubkey";
import { nostrEventId } from "../src/nostr-verify";
import { ARBITRATION_DISCLAIMER, excludedOperatorPubkeys, memoizeById, verifyArbitrationHttp } from "../src/arbitration";
import { arbitrationDocPointer, buildLlmsCompact, buildLlmsTxt } from "../src/llms";
import type { NostrEvent } from "../../../packages/protocol/src/verify";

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
    expect(names).toHaveLength(20);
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
    expect(((await handler("tools/list", {}, 5)).result as { tools: unknown[] }).tools).toHaveLength(20);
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

    const loose = await post(JSON.stringify({ events: [{ id: "ab".repeat(32), content: "prefix nsec1abc" }] }), on);
    expect(loose.status).not.toBe(400);
    const looseBody = await loose.json() as { error?: string; dropped_events?: { reason: string }[] };
    expect(looseBody.error).not.toBe("secret_sent");
    expect(looseBody.dropped_events ?? []).toEqual([]);

    const outside = await post(JSON.stringify({ note: "see nsec1abc", events: [{ id: "ab".repeat(32) }] }), on);
    expect(outside.status).toBe(400);
    expect((await outside.json() as { error: string }).error).toBe("secret_sent");
    noStore(outside);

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
    expect(u.status).toBe("none");
    expect(u.bound).toBe(false);
    expect(u.error).toBe("no_requester_consent");
    expect(u.status === "none" && u.bound === false).toBe(true);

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
    expect(names).toHaveLength(22);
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

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}
function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}
function to5(bytes: Uint8Array): number[] {
  let acc = 0, bits = 0;
  const out: number[] = [];
  for (const value of bytes) {
    acc = (acc << 8) | value;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
  }
  if (bits) out.push((acc << (5 - bits)) & 31);
  return out;
}
function encodeBech32(hrp: string, bytes: Uint8Array): string {
  const data = to5(bytes);
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...checksum].map((d) => CHARSET[d]).join("");
}

describe("GO-KM-ARB-2 step A2 hardening", () => {
  const on = { KM_ARBITRATION_ENABLED: "1" };
  const nsec = encodeBech32("nsec", new Uint8Array(32));
  const ncrypt = encodeBech32("ncryptsec", Uint8Array.from([2, 16, 1, ...new Uint8Array(16)]));

  it("drops only checksum-valid secrets inside events and 400s broad secrets outside events", async () => {
    expect(nsec.startsWith("nsec1")).toBe(true);
    expect(nsec).toHaveLength(63);
    const ruled = thread({ filer: "requester", directed: true });
    const poisonId = "aa".repeat(32);
    const noisy = sign(ruled.bob, 1, [], "prefix nsec1notachecksum NCRYPTSEC ncryptsec", 250);
    const mixed = await post(JSON.stringify({
      events: [
        ...ruled.events,
        noisy,
        { id: poisonId, kind: 1, content: `leaked ${nsec} and ${ncrypt.toUpperCase()}`, tags: [], pubkey: "bb".repeat(32), created_at: 1, sig: "cc".repeat(64) },
        { privkey: "nope", id: "dd".repeat(32) },
      ],
    }), on);
    expect(mixed.status).toBe(200);
    const body = await mixed.json() as {
      ok: boolean; bound: boolean; error: string | null;
      dropped_events: { id: string | null; reason: string }[];
      invalid_signature_ids: string[];
    };
    expect(body.ok).toBe(true);
    expect(body.bound).toBe(true);
    expect(body.error).toBeNull();
    expect(body.dropped_events).toEqual([
      { id: poisonId, reason: "contains_secret" },
      { id: "dd".repeat(32), reason: "contains_secret" },
    ]);
    expect(body.invalid_signature_ids).not.toContain(poisonId);

    const note = await post(JSON.stringify({ note: "ncryptsec leak", events: ruled.events }), on);
    expect(note.status).toBe(400);
    expect((await note.json() as { error: string }).error).toBe("secret_sent");
  });

  it("canonicalizes hex, reports protocol auth drops, and fails closed when nothing valid remains", async () => {
    const ruled = thread({ filer: "requester", directed: true });
    const upper = ruled.events.map((ev) => ({ ...ev, id: ev.id.toUpperCase(), pubkey: ev.pubkey.toUpperCase(), sig: ev.sig.toUpperCase() }));
    const ok = await post(JSON.stringify({ events: upper, target_need_id: ruled.events[0]!.id.toUpperCase() }), on);
    expect(ok.status).toBe(200);
    const okBody = await ok.json() as { ok: boolean; bound: boolean; invalid_signature_ids: string[] };
    expect(okBody.ok).toBe(true);
    expect(okBody.bound).toBe(true);
    expect(okBody.invalid_signature_ids).toEqual([]);

    const deadId = "ee".repeat(32);
    const none = await post(JSON.stringify({ events: [{ id: deadId, pubkey: "ff".repeat(32), sig: "ab".repeat(64), kind: 1, created_at: 0, tags: [], content: "" }] }), on);
    expect(none.status).toBe(200);
    const noneBody = await none.json() as { ok: boolean; error: string; bound: boolean; status: string; invalid_signature_ids: string[] };
    expect(noneBody.ok).toBe(false);
    expect(noneBody.error).toBe("no_valid_events");
    expect(noneBody.bound).toBe(false);
    expect(noneBody.status).toBe("none");
    expect(noneBody.invalid_signature_ids).toEqual([deadId]);
  });

  it("passes nowS and a strict memoized verifySignature hook", async () => {
    let calls = 0;
    const hook = memoizeById((ev: NostrEvent) => {
      calls += 1;
      return ev.kind === 1;
    });
    const ev = { id: "12".repeat(32), pubkey: "34".repeat(32), sig: "56".repeat(64), kind: 1, created_at: 1, tags: [], content: "" } as NostrEvent;
    expect(hook(ev)).toBe(true);
    expect(hook(ev)).toBe(true);
    expect(calls).toBe(1);
    const lying = memoizeById(() => 1 as unknown as boolean);
    expect(lying(ev)).toBe(false);

    const ruled = thread({ filer: "requester", directed: true });
    const skewed = await verifyArbitrationHttp(JSON.stringify({ events: ruled.events }), {
      db: env.DB,
      salt: "test-only-submit-salt",
      ip: "203.0.113.40",
      productionSaltMissing: false,
      excludedOperatorPubkeys: excludedOperatorPubkeys(e),
      now: -400_000,
    });
    expect(skewed.status).toBe(200);
    expect(skewed.body.bound).toBe(false);
    expect(skewed.body.error).toBe("future_dated");

    const ahead = thread({ filer: "requester", directed: true });
    const future421 = sign(ahead.bob, 421, [["e", ahead.events[0]!.id, "", "need"], ["p", ahead.alice.pk], ["arbiter", ahead.ada.pk, "ruling-only", "ada", ahead.events[4]!.id]], "shipped", Math.floor(Date.now() / 1000) + 3600);
    const viaHttp = await post(JSON.stringify({ events: [ahead.events[0], future421, ahead.events[2], ahead.events[3], ahead.events[4]] }), on);
    const viaBody = await viaHttp.json() as { bound: boolean; error: string | null };
    expect(viaBody.bound).toBe(false);
    expect(viaBody.error).toBe("future_dated");
  });

  it("unions the result-signing pubkey and env custodial zapper keys into operator exclusions", async () => {
    const result = key();
    const zap = key().pk;
    const excluded = excludedOperatorPubkeys({ KM_RESULT_SK_HEX: bytesToHex(result.sk), CUSTODIAL_ZAPPER_KEYS: zap.toUpperCase() });
    expect(excluded).toContain(result.pk);
    expect(excluded).toContain(zap);
    expect(excludedOperatorPubkeys({ KM_RESULT_SK_HEX: "zz" })).not.toContain("zz");

    const ruled = thread({ filer: "requester", directed: true });
    const blocked = await post(JSON.stringify({ events: ruled.events }), { ...on, KM_RESULT_SK_HEX: bytesToHex(ruled.ada.sk) });
    const body = await blocked.json() as { bound: boolean; error: string | null };
    expect(body.bound).toBe(false);
    expect(body.error).toBe("operator_key");

    const zapBlocked = await post(JSON.stringify({ events: ruled.events }), { ...on, CUSTODIAL_ZAPPER_KEYS: ruled.ada.pk });
    expect((await zapBlocked.json() as { error: string | null }).error).toBe("operator_key");
  });

  it("serves /arbitration/verify before loadSnapshot, omits OpenAPI unless flagged, and no-stores OPTIONS", async () => {
    const pathsOf = (flags?: { arbitration?: boolean }) => (buildOpenApi("https://example.com", flags) as { paths: Record<string, unknown> }).paths;
    expect(pathsOf()).not.toHaveProperty("/arbitration/verify");
    expect(pathsOf({})).not.toHaveProperty("/arbitration/verify");
    expect(pathsOf({ arbitration: false })).not.toHaveProperty("/arbitration/verify");
    expect(pathsOf({ arbitration: true })).toHaveProperty("/arbitration/verify");

    const opt = await handleRequest(new Request(`${O}/arbitration/verify`, { method: "OPTIONS" }), { ...e, ...on });
    expect(opt.status).toBe(200);
    noStore(opt);
    expect(opt.headers.get("Access-Control-Allow-Methods")).toContain("POST");

    const optOff = await handleRequest(new Request(`${O}/arbitration/verify`, { method: "OPTIONS" }), e);
    expect(optOff.status).toBe(404);
    noStore(optOff);

    const real = env.DB as D1Database;
    let catalog = 0;
    const guarded = {
      prepare(sql: string) {
        if (!sql.includes("rate_limits")) {
          catalog += 1;
          throw new Error("catalog read: " + sql);
        }
        return real.prepare(sql);
      },
    } as unknown as D1Database;
    const kv = { get() { catalog += 1; throw new Error("catalog kv"); } };
    const ruled = thread({ filer: "requester", directed: true });
    const res = await handleRequest(new Request(`${O}/arbitration/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.77" },
      body: JSON.stringify({ events: ruled.events }),
    }), { ...e, ...on, DB: guarded, KV: kv as unknown as Env["KV"] });
    expect(res.status).toBe(200);
    expect((await res.json() as { bound: boolean }).bound).toBe(true);
    expect(catalog).toBe(0);
  });

  it("validates builder output through protocol parsers and never treats status as bound", async () => {
    const mcp = (args: Record<string, unknown>) => handleRequest(new Request(`${O}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "build_arbitration_event", arguments: args } }),
    }), { ...e, ...on });
    const built = async (args: Record<string, unknown>) => ((await (await mcp(args)).json()) as { result: { structuredContent: Record<string, unknown> } }).result.structuredContent;

    const thumbs = "\u{1F44D}".repeat(80);
    const profile = await built({ type: "arbiter_profile", slug: "ada", name: thumbs, summary: "Ruling-only notes.", fee_policy: "display only", sla_hours: 24 });
    expect(profile.ok).toBe(true);
    expect(profile.bound).toBe(false);
    expect(profile.status).toBeUndefined();
    expect(JSON.stringify(profile.unsigned_event)).not.toContain("expiration");

    const tooLong = await built({ type: "arbiter_profile", slug: "ada", name: "\u{1F44D}".repeat(81), summary: "Ruling-only notes.", fee_policy: "display only", sla_hours: 24 });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.error).toBe("bad_fields");

    const bidi = await built({ type: "arbiter_profile", slug: "ada", name: "Ada\u202e", summary: "Ruling-only notes.", fee_policy: "display only", sla_hours: 24 });
    expect(bidi.error).toBe("bidi");
    const urlFee = await built({ type: "arbiter_profile", slug: "ada", name: "Ada", summary: "Ruling-only notes.", fee_policy: "see https://example.com", sla_hours: 24 });
    expect(urlFee.ok).toBe(false);
    const markup = await built({ type: "arbiter_profile", slug: "ada", name: "Ada", summary: "a < b", fee_policy: "flat", sla_hours: 24 });
    expect(markup.ok).toBe(false);

    const expired = await built({ type: "dispute", arbiter_pubkey: key().pk, need_id: "ab".repeat(32), fulfillment_id: "cd".repeat(32), stage: "escalated", reason: "other", expiration: 1_900_000_000 });
    expect(expired.error).toBe("forbidden_tag");
    const rulingExp = await built({ type: "ruling", need_id: "ab".repeat(32), fulfillment_id: "cd".repeat(32), dispute_id: "ef".repeat(32), requester: "11".repeat(32), fulfiller: "22".repeat(32), verdict: "requester", rationale: "Goods were not delivered.", expiration: 9 });
    expect(rulingExp.error).toBe("forbidden_tag");

    const ruled = thread({ filer: "requester", directed: true });
    const [need, ful] = ruled.events;
    const badKind = await built({ type: "dispute", arbiter_pubkey: ruled.ada.pk, need_id: need!.id, fulfillment_id: ful!.id, stage: "escalated", reason: "non_delivery", thread_events: [need, { ...ful, kind: 1 }] });
    expect(badKind.error).toBe("bad_thread");
    const badId = await built({ type: "dispute", arbiter_pubkey: ruled.ada.pk, need_id: "99".repeat(32), fulfillment_id: ful!.id, stage: "escalated", reason: "non_delivery", thread_events: [need, ful] });
    expect(badId.error).toBe("bad_thread");
    const badSig = await built({ type: "dispute", arbiter_pubkey: ruled.ada.pk, need_id: need!.id, fulfillment_id: ful!.id, stage: "escalated", reason: "non_delivery", thread_events: [need, { ...ful, sig: "ab".repeat(64) }] });
    expect(badSig.error).toBe("bad_thread");

    const loose = { ...ful, content: ful!.content + " nsec1notvalid" };
    const resigned = sign(ruled.bob, 421, loose.tags, loose.content, loose.created_at);
    const okThread = await built({ type: "dispute", arbiter_pubkey: ruled.ada.pk, need_id: need!.id, fulfillment_id: resigned.id, stage: "escalated", reason: "non_delivery", content: "short note", thread_events: [need, resigned] });
    expect(okThread.ok).toBe(true);
    expect(okThread.bound).toBe(false);
    expect(okThread.status).toBeUndefined();
    expect(JSON.stringify(okThread)).not.toMatch(/"status":\s*"escalated"/);
    const tags = (okThread.unsigned_event as { tags: string[][] }).tags;
    expect(tags.some((t) => t[0] === "thread")).toBe(true);
    expect(tags.some((t) => t[0] === "expiration")).toBe(false);
  });

  it("points at optional arbitration only when the flag is on", async () => {
    const off = await (await handleRequest(new Request(`${O}/llms.txt`), e)).text();
    expect(off).not.toContain("OPTIONAL-ARBITRATION.md");
    expect(arbitrationDocPointer(false)).toBe("");
    expect(arbitrationDocPointer(undefined)).toBe("");
    const pointer = arbitrationDocPointer(true);
    expect(pointer.split("\n").filter(Boolean)).toHaveLength(2);
    expect(pointer).toContain("docs/OPTIONAL-ARBITRATION.md");
    expect(pointer).toContain("KlickyMart never holds funds, never acts as an arbiter, and does not verify, endorse, or supervise arbiters.");
    const compact = buildLlmsCompact(O, "bot@klickymart.com", ["wss://relay.klickymart.com"], null, { arbitrationEnabled: true });
    const full = buildLlmsTxt(O, "bot@klickymart.com", ["wss://relay.klickymart.com"], undefined, null, { arbitrationEnabled: true });
    expect(compact).toContain(pointer.trim());
    expect(full).toContain(pointer.trim());
    expect(buildLlmsCompact(O, "bot@klickymart.com", ["wss://relay.klickymart.com"])).not.toContain("OPTIONAL-ARBITRATION.md");
  });
});
