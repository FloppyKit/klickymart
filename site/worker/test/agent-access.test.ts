import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";
import { parseRelayUrls } from "../src/agent-capabilities";
import { NOSTR_KIND_CRAWL_RECORD } from "../src/nostr-kinds";
import wranglerToml from "../../wrangler.toml?raw";

describe("agent routes (worker integration)", () => {
  it("GET /.well-known/klickymart.json", async () => {
    const res = await SELF.fetch("https://example.com/.well-known/klickymart.json");
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      endpoints?: { query?: string; summary?: string };
      record_schema_version?: string;
      relays?: string[];
      license?: { data?: { spdx?: string } };
    };
    expect(j.record_schema_version).toBe("0.5-draft");
    expect((j.endpoints as Record<string, string> | undefined)?.["/summary.json"]).toContain("/summary.json");
    expect(j.relays?.length).toBeGreaterThan(0);
    expect(j.license?.data?.spdx).toBe("CC0-1.0");
  });

  it("GET /summary.json", async () => {
    const res = await SELF.fetch("https://example.com/summary.json");
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      records: number;
      by_status: Record<string, number>;
      by_btc_grade: Record<string, number>;
    };
    expect(j.records).toBeGreaterThan(0);
    expect(typeof j.by_status).toBe("object");
    expect(j.by_btc_grade).toHaveProperty("ungraded");
  });

  it("GET /q short filter link returns JSON", async () => {
    const res = await SELF.fetch("https://example.com/q?btc=2&guest=1&pay=lightning&limit=5", {
      headers: { Accept: "application/json" },
    });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { count: number; items: unknown[] };
    expect(j.count).toBeLessThanOrEqual(5);
    expect(Array.isArray(j.items)).toBe(true);
  });

  it("GET /q returns HTML when Accept is text/html", async () => {
    const res = await SELF.fetch("https://example.com/q?btc=2&guest=1&pay=lightning&limit=3", {
      headers: { Accept: "text/html" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Query results");
    expect(html).toContain("km-table");
  });

  it("GET /docs/relay-filters documents REQ recipes", async () => {
    const res = await SELF.fetch("https://example.com/docs/relay-filters");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Relay REQ filters");
    expect(html).toContain("status:crawled");
    expect(html).toContain("pay:lightning");
    expect(html).toContain("guest:yes");
    expect(html).toContain("klickymart");
    expect(html).toContain(String(NOSTR_KIND_CRAWL_RECORD));
  });

  it("GET /export.ndjson returns NDJSON stream", async () => {
    const res = await SELF.fetch("https://example.com/export.ndjson?limit=2");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("ndjson");
    const text = await res.text();
    expect(text.trim().split("\n").length).toBeGreaterThanOrEqual(1);
  });

  it("POST /mcp tools/list", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { result?: { tools?: unknown[] } };
    expect(j.result?.tools?.length).toBeGreaterThanOrEqual(2);
  });
});

describe("wrangler production config", () => {
  it("declares klickymart.com custom domains for production deploy", () => {
    const toml = wranglerToml;
    expect(toml).toContain("[env.production]");
    expect(toml).toContain('pattern = "klickymart.com"');
    expect(toml).toContain("custom_domain = true");
    expect(toml).toContain('pattern = "www.klickymart.com"');
    expect(toml).toContain("RELAY_URLS");
    const blocks = toml.split(/^\[/m);
    const prodVars = blocks.find((b) => b.startsWith("env.production.vars]")) ?? "";
    expect(prodVars).toContain('RELAY_URLS = "wss://relay.klickymart.com,wss://nos.lol,wss://relay.primal.net"');
    expect(prodVars).not.toMatch(/^RELAY_URLS\s*=.*relay\.damus\.io/m);
  });

  // GO-KM-CRAWL-QUEUE: pending-crawl queue + live-result domain queue are on in production only.
  it("turns the pending-crawl queue and the live-domain queue on in production only", () => {
    const blocks = wranglerToml.split(/^\[/m);
    const block = (header: string) => blocks.find((b) => b.startsWith(header)) ?? "";
    const defaults = block("vars]");
    const production = block("env.production.vars]");
    expect(defaults).toContain('KM_CRAWL_QUEUE = "off"');
    expect(defaults).not.toContain('KM_CRAWL_QUEUE = "on"');
    expect(defaults).not.toContain('PENDING_QUEUE_ENABLED = "true"');
    expect(production).toContain('KM_CRAWL_QUEUE = "on"');
    expect(production).toContain('PENDING_QUEUE_ENABLED = "true"');
  });
});

describe("relay url parsing", () => {
  it("falls back to public relays and parses comma lists", () => {
    expect(parseRelayUrls(undefined)).toEqual(["wss://relay.damus.io", "wss://nos.lol", "wss://relay.primal.net"]);
    expect(parseRelayUrls("wss://relay.damus.io,wss://nos.lol, wss://relay.primal.net")).toEqual([
      "wss://relay.damus.io",
      "wss://nos.lol",
      "wss://relay.primal.net",
    ]);
  });
});
