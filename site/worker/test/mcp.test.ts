import { describe, it, expect } from "vitest";
import { createMcpHandler, parseMcpRequest } from "../src/mcp";

describe("mcp", () => {
  it("parses JSON-RPC", () => {
    const p = parseMcpRequest(JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }));
    expect(p?.method).toBe("ping");
  });

  it("tools/list returns two tools", async () => {
    const handler = createMcpHandler({
      runQuery: async () => ({ body: { items: [] }, filter_ms: 0 }),
      getRecord: async () => null,
    });
    const r = await handler("tools/list", {}, 1);
    const tools = (r.result as { tools: unknown[] }).tools;
    expect(tools).toHaveLength(20); // facilitate_purchase paused (KM-002); watch_item hidden until WATCH_TOOL_ENABLED=1; +5 local shelf tools
  });

  // GO-KM-README-MCP: the README and /about name the live tools, not the old three.
  it("tools/list is the live tools plus the five local shelf tools", async () => {
    const handler = createMcpHandler({
      runQuery: async () => ({ body: { items: [] }, filter_ms: 0 }),
      getRecord: async () => null,
    });
    const r = await handler("tools/list", {}, 1);
    const names = (r.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(names).toEqual([
      "search_merchants", "get_record", "check_domain",
      "find_offers", "get_landed_price",
      "build_experience_note", "get_checkout_map", "recheck_domain", "flag_stale_checkout",
      "find_alternatives", "find_agent_native",
      "get_reviews", "submit_review", "submit_store",
      "wallet_setup_guide",
      "build_stall_event", "build_offer_event", "submit_stall", "submit_offer", "list_local_stalls",
    ]);
    expect(names).not.toContain("watch_item");
  });
});
