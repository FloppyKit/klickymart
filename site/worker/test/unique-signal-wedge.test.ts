import { describe, expect, it, beforeAll } from "vitest";
import { SELF } from "cloudflare:test";
import { ingestFromNdjsonText } from "../src/ingest";
import { rowsToSnapshot, type Snapshot } from "../src/index-mem";
import { anCount, anOf, clearAgentNative, mergeAgentNative, agentNativeSummary } from "../src/agent-native";
import { querySnapshot, validateQueryParams } from "../src/query";
import { agentReadiness } from "../../../packages/core/src/explain";
import { rowToCompact } from "../src/records-api";
import { checkDomain } from "../src/check";
import { createMcpHandler, mcpToolsList } from "../src/mcp";
import REAL from "../../../data/events.ndjson?raw";
import AN from "../../../data/events.agent-native.ndjson?raw";

let snap: Snapshot;
beforeAll(async () => {
  const main = await ingestFromNdjsonText(REAL as string, { allowSynthetic: false, verifyEvents: false, sourceLabel: "t" });
  const an = await ingestFromNdjsonText(AN as string, { allowSynthetic: false, verifyEvents: false, sourceLabel: "t-an" });
  clearAgentNative();
  mergeAgentNative(main.rows, an.rows);
  snap = rowsToSnapshot([...main.rows.values()], main.report.version, main.report.source);
});

const q = (s: string) => {
  const v = validateQueryParams(new URLSearchParams(s));
  if (!v.ok) throw new Error(v.message);
  return querySnapshot(snap, v.params);
};

function runQuery(sp: URLSearchParams) {
  const v = validateQueryParams(sp);
  if (!v.ok) throw new Error(`${v.param}: ${v.message}`);
  const result = querySnapshot(snap, v.params);
  const items = result.items.map((r) => ({ ...rowToCompact(r, "https://x"), guest: r.guest === null ? null : r.guest === 1 }));
  return { body: { version: "t", total: result.total, count: result.count, items, filter_ms: result.filter_ms }, filter_ms: result.filter_ms };
}
const handler = () => createMcpHandler({ runQuery: async (sp) => runQuery(sp), getRecord: async () => null });
type McpOk = { error?: { message: string }; result?: { structuredContent?: { total: number; items: { d: string; guest: boolean | null; co: number | null; agent_readiness: { ready: boolean; no_browser_pay: boolean }; agent_native?: { label: string } }[] } } };

describe("GO-KM-UTILITY-4 ready=1 and agent_readiness", () => {
  it("ready=1 is only the verified checkout or no-browser path, never guest null or co null", () => {
    expect(validateQueryParams(new URLSearchParams("ready=0")).ok).toBe(false);
    expect(validateQueryParams(new URLSearchParams("ready=yes")).ok).toBe(false);
    const r = q("ready=1&limit=500");
    expect(r.total).toBeGreaterThan(0);
    expect(r.items.some((row) => row.d === "cryptocloaks.com")).toBe(true);
    expect(r.items.some((row) => row.d === "amazon.com")).toBe(false);
    expect(r.items.some((row) => row.d === "import-corner.com")).toBe(false);
    for (const row of r.items) {
      const ar = rowToCompact(row, "https://x").agent_readiness;
      expect(ar.ready).toBe(true);
      expect(row.status).toBe("crawled");
      if (!ar.no_browser_pay) {
        expect(row.guest).toBe(1);
        expect(row.co).not.toBeNull();
        expect(row.co!).toBeGreaterThanOrEqual(2);
      }
      expect(ar.guest_confirmed === null).toBe(row.guest === null);
      expect(typeof ar.ready).toBe("boolean");
      for (const v of Object.values(ar)) expect(typeof v).not.toBe("number");
      expect(Object.keys(ar).sort()).toEqual(["checkout_stage_reached", "first_blocker", "guest_confirmed", "no_browser_pay", "ready", "shipping_shown_before_pay"]);
    }
  });

  it("agent_readiness keeps null for unknown guest, blocker, and shipping, and invents no score", () => {
    const amazon = snap.rows.find((r) => r.d === "amazon.com")!;
    const ar = rowToCompact(amazon, "https://x").agent_readiness;
    expect(ar).toEqual({
      ready: false,
      guest_confirmed: null,
      checkout_stage_reached: "cart",
      first_blocker: "no-checkout-button",
      shipping_shown_before_pay: null,
      no_browser_pay: false,
    });
    const cloaks = rowToCompact(snap.rows.find((r) => r.d === "cryptocloaks.com")!, "https://x").agent_readiness;
    expect(cloaks.ready).toBe(true);
    expect(cloaks.guest_confirmed).toBe(true);
    expect(cloaks.checkout_stage_reached).toBe("payment");
    expect(cloaks.first_blocker).toBe("none");
    expect(cloaks.shipping_shown_before_pay).toBe(false);
    const bare = agentReadiness(
      { status: "crawled", guest: null, co: null },
      {},
      { no_browser_pay: true, verified_paid_rail: true },
    );
    expect(bare.ready).toBe(true);
    expect(bare.guest_confirmed).toBeNull();
    expect(bare.checkout_stage_reached).toBeNull();
    expect(bare.first_blocker).toBeNull();
    expect(bare.shipping_shown_before_pay).toBeNull();
    expect(bare.no_browser_pay).toBe(true);
    const unknownShip = agentReadiness({ status: "crawled", guest: null, co: null }, { ship: { pre_pay: null } }, {});
    expect(unknownShip.shipping_shown_before_pay).toBeNull();
    expect(unknownShip.ready).toBe(false);
  });

  it("MCP search_merchants ready:true matches /q?ready=1, and HTTP keeps nulls", async () => {
    const m = await handler()("tools/call", { name: "search_merchants", arguments: { ready: true, limit: 100 } }, 1) as McpOk;
    expect(m.error).toBeUndefined();
    const body = m.result!.structuredContent!;
    expect(body.total).toBe(q("ready=1&limit=500").total);
    expect(body.items.length).toBeGreaterThan(0);
    for (const item of body.items) {
      expect(item.agent_readiness.ready).toBe(true);
      if (!item.agent_readiness.no_browser_pay) {
        expect(item.guest).toBe(true);
        expect(item.co).not.toBeNull();
      }
    }
    expect((await SELF.fetch("https://example.com/q?ready=0")).status).toBe(400);
    const http = await (await SELF.fetch("https://example.com/q?ready=1&limit=500")).json() as { items: { agent_readiness: { ready: boolean; no_browser_pay: boolean }; guest: boolean | null; co: number | null }[] };
    for (const item of http.items) {
      expect(item.agent_readiness.ready).toBe(true);
      if (!item.agent_readiness.no_browser_pay) expect(item.guest).not.toBeNull();
    }
    const check = await (await SELF.fetch("https://example.com/check?domain=amazon.com")).json() as { agent_readiness: { guest_confirmed: boolean | null; shipping_shown_before_pay: boolean | null; ready: boolean } };
    expect(check.agent_readiness.guest_confirmed).toBeNull();
    expect(check.agent_readiness.shipping_shown_before_pay).toBeNull();
    expect(check.agent_readiness.ready).toBe(false);
    expect(JSON.stringify(check.agent_readiness)).not.toMatch(/"score"|"rank"/);
    const missing = checkDomain(snap, "not-a-store.example", "https://x");
    expect(missing.ok && missing.body.agent_readiness).toMatchObject({ guest_confirmed: null, first_blocker: null, checkout_stage_reached: null, shipping_shown_before_pay: null, ready: false });
  });
});

describe("GO-KM-UTILITY-4 verified_only and /agent-native.json", () => {
  it("verified_only drops claimed rows and the JSON counts match the index", async () => {
    const tools = (mcpToolsList() as { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] }).tools;
    expect(tools.find((t) => t.name === "search_merchants")!.inputSchema.properties.ready).toBeTruthy();
    expect(tools.find((t) => t.name === "find_agent_native")!.inputSchema.properties.verified_only).toBeTruthy();
    const summary = agentNativeSummary();
    expect(summary.totals.total).toBe(anCount());
    expect(summary.totals.verified + summary.totals.claimed).toBe(summary.totals.total);
    expect(summary.totals.verified).toBe(q("rail_status=verified-402&limit=500").total);
    for (const c of ["l402", "x402", "vpn", "esim", "vps-hosting", "gift-cards", "nostr-native", "agent-commerce"]) {
      expect(summary.categories[c].total).toBe(summary.categories[c].verified + summary.categories[c].claimed);
    }
    const m = await handler()("tools/call", { name: "find_agent_native", arguments: { verified_only: true, limit: 100 } }, 2) as McpOk;
    expect(m.error).toBeUndefined();
    const sc = m.result!.structuredContent!;
    expect(sc.total).toBe(summary.totals.verified);
    expect(sc.items.length).toBeGreaterThan(0);
    for (const item of sc.items) expect(item.agent_native?.label).toBe("verified-402");
    expect(sc.items.some((i) => i.d === "sats4ai.com")).toBe(false);
    expect(anOf("sats4ai.com")?.label).toBe("claimed");
    const conflict = await handler()("tools/call", { name: "find_agent_native", arguments: { verified_only: true, rail_status: "claimed" } }, 3);
    expect(conflict.error?.message).toMatch(/verified_only/);
    const http = await (await SELF.fetch("https://example.com/agent-native.json")).json() as { totals: { verified: number; claimed: number; total: number }; categories: Record<string, { total: number }>; license: { data: string }; note: string };
    expect(http.license.data).toBe("CC0-1.0");
    expect(http.totals.verified + http.totals.claimed).toBe(http.totals.total);
    expect(http.categories.l402).toBeTruthy();
    expect(http.categories["vps-hosting"]).toBeTruthy();
    expect(http.note).toMatch(/not a score/);
    expect((await SELF.fetch("https://example.com/openapi.json")).status).toBe(200);
    const oa = await (await SELF.fetch("https://example.com/openapi.json")).text();
    expect(oa).toContain("/agent-native.json");
    expect(oa).toContain("ready");
  });
});
