import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";
import { handleRequest } from "../src/router";

const O = "https://example.com";

describe("GO-KM-BEACON-1-LLMS-DIET: compact /llms.txt and full /llms-full.txt", () => {
  it("/llms.txt is compact (<= 8192 bytes) and keeps core routing + honesty rules", async () => {
    const r = await SELF.fetch(`${O}/llms.txt`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const txt = await r.text();
    const bytes = new TextEncoder().encode(txt).length;
    expect(bytes).toBeLessThanOrEqual(8192);
    expect(bytes).toBeGreaterThan(2000);
    for (const needle of [
      "/llms-full.txt",
      "/mcp",
      "/q",
      "/check",
      "/landed?zip=10001",
      "/export.ndjson",
      "Tips are shown but add no ranking weight",
      "FloppyKitMapBot",
    ]) {
      expect(txt, needle).toContain(needle);
    }
    expect(txt).not.toContain("zip=60601");
  });

  it("/llms-full.txt retains the full reference, MCP schemas, and canonical klickymart review namespace", async () => {
    const [compact, full] = await Promise.all([
      (await SELF.fetch(`${O}/llms.txt`)).text(),
      (await SELF.fetch(`${O}/llms-full.txt`)).text(),
    ]);
    expect(full.length).toBeGreaterThan(compact.length + 30000);
    expect(full).toContain("## MCP tools");
    expect(full).toContain("## HTTP API paths");
    expect(full).toContain('"L", "klickymart"');
    expect(full).toContain('"l", "review", "klickymart"');
    expect(full).not.toContain('"L", "nip-xx"');
  });

  it("production-shaped /llms.txt stays <= 7992 bytes; the sell skill link stays on /llms-full.txt", async () => {
    const shaped = {
      ...env,
      SITE_ORIGIN: "https://klickymart.com",
      SITE_TIP_LUD16: "zap@klickymart.com",
      RELAY_URLS: "wss://relay.klickymart.com,wss://nos.lol,wss://relay.primal.net",
    };
    const compact = await handleRequest(new Request("https://klickymart.com/llms.txt"), shaped);
    expect(compact.status).toBe(200);
    const txt = await compact.text();
    expect(new TextEncoder().encode(txt).length).toBeLessThanOrEqual(7992);
    expect(txt).not.toContain("examples/skills/sell-on-klickymart");
    const full = await (await handleRequest(new Request("https://klickymart.com/llms-full.txt"), shaped)).text();
    expect(full).toContain("examples/skills/sell-on-klickymart/SKILL.md");
  });

  it("/index.md serves the compact guide (<= 8192 bytes) as text/markdown", async () => {
    const r = await SELF.fetch(`${O}/index.md`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/markdown");
    const txt = await r.text();
    expect(new TextEncoder().encode(txt).length).toBeLessThanOrEqual(8192);
    expect(txt).toContain("/llms-full.txt");
  });
});
