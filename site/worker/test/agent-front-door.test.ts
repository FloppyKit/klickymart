/** GO-KM-UTILITY-2: homepage Accept negotiation, agent.json alias, hidden watch_item, check next_step. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { cacheKeyFor, clearEdgeCacheMemory, negotiateHome, setEdgeCacheEnabled } from "../src/edge-cache";
import { handleRequest, type Env } from "../src/router";
import { createMcpHandler, mcpToolsList } from "../src/mcp";

const O = "https://example.com";
const ORIGIN = "https://klickymart.com";
const HOME_LINK = `</llms.txt>; rel="describedby", </.well-known/mcp/server-card.json>; rel="service-desc", </openapi.json>; rel="alternate"; type="application/openapi+json"`;

const mcp = (body: unknown, extra?: Record<string, string>) =>
  SELF.fetch(`${O}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...extra }, body: JSON.stringify(body) });

describe("negotiateHome", () => {
  it("keeps markdown, refuses star and low-q json, and prefers explicit json", () => {
    expect(negotiateHome("text/markdown")).toBe("markdown");
    expect(negotiateHome("text/html")).toBe("html");
    expect(negotiateHome("*/*")).toBe("html");
    expect(negotiateHome("application/json;q=0.1")).toBe("html");
    expect(negotiateHome("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")).toBe("html");
    expect(negotiateHome("application/json")).toBe("json");
    expect(negotiateHome("application/json, text/html;q=0.8")).toBe("json");
    expect(negotiateHome("application/json, text/markdown;q=0.1")).toBe("json");
    expect(negotiateHome("text/markdown, application/json;q=0.2")).toBe("markdown");
    expect(negotiateHome("application/json, text/html")).toBe("html");
  });

  it("splits GET / cache keys by the same negotiator", () => {
    const key = (accept: string) => cacheKeyFor(new Request(`${ORIGIN}/`, { headers: { Accept: accept } }));
    expect(key("application/json")).not.toBe(key("text/html"));
    expect(key("text/markdown")).not.toBe(key("text/html"));
    expect(key("application/json")).not.toBe(key("text/markdown"));
    expect(key("*/*")).toBe(key("text/html"));
    expect(key("application/json;q=0.1")).toBe(key("text/html"));
  });
});

describe("GET / discovery", () => {
  beforeEach(() => {
    clearEdgeCacheMemory();
    setEdgeCacheEnabled(true);
  });
  afterEach(() => setEdgeCacheEnabled(null));

  it("serves JSON, markdown, and HTML+Link without crossing cache variants", async () => {
    const e = env as unknown as Env;
    const json = await handleRequest(new Request(`${O}/`, { headers: { Accept: "application/json" } }), e);
    expect(json.status).toBe(200);
    expect(json.headers.get("content-type")).toContain("application/json");
    expect(json.headers.get("content-type")).toContain("charset=utf-8");
    expect(json.headers.get("Vary")).toBe("Accept");
    expect(json.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const card = await json.json() as Record<string, unknown>;
    expect(card.name).toBe("KlickyMart");
    expect(card.llms_txt).toBe(`${ORIGIN}/llms.txt`);
    expect(card.llms_full_txt).toBe(`${ORIGIN}/llms-full.txt`);
    expect(card.mcp).toBe(`${ORIGIN}/mcp`);
    expect(card.mcp_server_card).toBe(`${ORIGIN}/.well-known/mcp/server-card.json`);
    expect(card.openapi).toBe(`${ORIGIN}/openapi.json`);
    expect(card.agent_card).toBe(`${ORIGIN}/.well-known/agent-card.json`);
    const eps = card.endpoints as Record<string, string>;
    for (const p of ["/q", "/check", "/offers", "/landed", "/alternatives", "/submit", "/reviews", "/local.json", "/export.ndjson"]) {
      expect(eps[p]).toBe(`${ORIGIN}${p}`);
    }
    const summary = card.summary as { records: number; crawled: number; checkout_mapped: number; btc_private: number };
    expect(summary.records).toBeGreaterThan(0);
    expect(summary.crawled).toBeLessThanOrEqual(summary.records);
    expect(summary.checkout_mapped).toBeLessThanOrEqual(summary.records);
    expect(summary.btc_private).toBeLessThanOrEqual(summary.records);
    expect(JSON.stringify(card)).not.toMatch(/INGEST_TOKEN|SUBMIT_SALT|nsec/);

    const md = await handleRequest(new Request(`${O}/`, { headers: { Accept: "text/markdown" } }), e);
    expect(md.headers.get("content-type")).toContain("text/markdown");
    expect(md.headers.get("Vary")).toBe("Accept");
    expect(await md.text()).toContain("# KlickyMart");

    const html = await handleRequest(new Request(`${O}/`, { headers: { Accept: "text/html" } }), e);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(html.headers.get("Vary")).toBe("Accept");
    expect(html.headers.get("Link")).toBe(HOME_LINK);
    expect(await html.text()).toContain("<html");

    const htmlHit = await handleRequest(new Request(`${O}/`, { headers: { Accept: "text/html" } }), e);
    expect(htmlHit.headers.get("X-KM-Edge-Cache")).toBe("hit");
    expect(htmlHit.headers.get("Vary")).toBe("Accept");
    expect(htmlHit.headers.get("content-type")).toContain("text/html");
    expect(htmlHit.headers.get("Link")).toBe(HOME_LINK);

    const jsonHit = await handleRequest(new Request(`${O}/`, { headers: { Accept: "application/json" } }), e);
    expect(jsonHit.headers.get("X-KM-Edge-Cache")).toBe("hit");
    expect(jsonHit.headers.get("Vary")).toBe("Accept");
    expect(jsonHit.headers.get("content-type")).toContain("application/json");
    const again = await jsonHit.json() as { name: string };
    expect(again.name).toBe("KlickyMart");
  });
});

describe("agent.json alias", () => {
  it("matches agent-card.json byte for byte", async () => {
    const [a, b] = await Promise.all([
      SELF.fetch(`${O}/.well-known/agent.json`),
      SELF.fetch(`${O}/.well-known/agent-card.json`),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.headers.get("content-type")).toContain("application/json");
    expect(await a.text()).toBe(await b.text());
  });
});

describe("watch_item gating", () => {
  it("tools/list, server card, and llms.txt agree on 15 tools", async () => {
    const listed = await (await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json<{ result: { tools: { name: string }[] } }>();
    const names = listed.result.tools.map((t) => t.name);
    expect(names).toHaveLength(15);
    expect(names).not.toContain("watch_item");
    const card = await (await SELF.fetch(`${O}/.well-known/mcp/server-card.json`)).json<{ tools: { name: string }[] }>();
    const well = await (await SELF.fetch(`${O}/.well-known/mcp.json`)).json<{ tools: string[] }>();
    expect(card.tools.map((t) => t.name)).toEqual(names);
    expect(well.tools).toEqual(names);
    const llms = await (await SELF.fetch(`${O}/llms.txt`)).text();
    const i = llms.indexOf("## MCP");
    const bullets = llms.slice(i).split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(/[\s{]/, 1)[0]);
    expect(bullets.filter((n) => names.includes(n!))).toEqual(names);
    expect(llms).toContain("15 tools");
    expect(llms).not.toContain("- watch_item");
  });

  it("includes watch_item only when WATCH_TOOL_ENABLED=1, and a direct call stays polite", async () => {
    const e = env as unknown as Env;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const on = await handleRequest(new Request(`${O}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body }), { ...e, WATCH_TOOL_ENABLED: "1" });
    const names = ((await on.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toContain("watch_item");
    expect(names).toHaveLength(16);
    const card = await handleRequest(new Request(`${O}/.well-known/mcp/server-card.json`), { ...e, WATCH_TOOL_ENABLED: "1" });
    const cardNames = ((await card.json()) as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(cardNames).toEqual(names);

    const handler = createMcpHandler({ runQuery: async () => ({ body: { items: [] }, filter_ms: 0 }), getRecord: async () => null });
    const off = await handler("tools/call", { name: "watch_item", arguments: { gtin: "1" } }, 2);
    expect((off.result as { structuredContent: { served: boolean; reason: string } }).structuredContent).toEqual({ served: false, reason: "watch_item is not active yet" });
    expect(mcpToolsList({ watchEnabled: true }) as { tools: { name: string }[] }).not.toBeNull();
  });
});

describe("check next_step", () => {
  it("points a miss at /submit and submit_store on HTTP and MCP", async () => {
    const j = await (await SELF.fetch(`${O}/check?domain=never-seen-example.test`)).json<Record<string, unknown>>();
    expect(j.verdict).toBe("not-in-index");
    expect(j.submit).toBe(`${ORIGIN}/submit`);
    expect(j.mcp_tool).toBe("submit_store");
    expect(j.suggest).toBe(`${ORIGIN}/submit`);
    expect(j.github_issue).toContain("github.com/FloppyKit/klickymart/issues/new");
    const call = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check_domain", arguments: { domain: "never-seen-example.test" } } });
    const body = (await call.json<{ result: { structuredContent: Record<string, unknown> } }>()).result.structuredContent;
    expect(body.submit).toBe(`${ORIGIN}/submit`);
    expect(body.mcp_tool).toBe("submit_store");
  });

  it("adds next_step when an indexed crawled store has unknown checkout", async () => {
    const j = await (await SELF.fetch(`${O}/check?domain=shop-0.example`)).json<Record<string, unknown>>();
    expect(j.checkout_known).toBe(false);
    expect(j.status).toBe("crawled");
    const step = j.next_step as { recheck_domain: string; mcp_tools: string[]; note: string };
    expect(step.recheck_domain).toBe(`${ORIGIN}/recheck?domain=shop-0.example`);
    expect(step.mcp_tools).toEqual(["recheck_domain", "build_experience_note", "submit_review"]);
    expect(step.note).toContain("kind 422");
    const blocked = await (await SELF.fetch(`${O}/check?domain=microsoft.com`)).json<Record<string, unknown>>();
    expect(blocked.status).not.toBe("crawled");
    expect(blocked.next_step).toBeUndefined();
    const call = await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "check_domain", arguments: { domain: "shop-0.example" } } });
    const body = (await call.json<{ result: { structuredContent: { next_step: { mcp_tools: string[] } } } }>()).result.structuredContent;
    expect(body.next_step.mcp_tools).toContain("submit_review");
  });
});
