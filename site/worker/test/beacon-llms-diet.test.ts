import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";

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

  it("/index.md serves the compact guide (<= 8192 bytes) as text/markdown", async () => {
    const r = await SELF.fetch(`${O}/index.md`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/markdown");
    const txt = await r.text();
    expect(new TextEncoder().encode(txt).length).toBeLessThanOrEqual(8192);
    expect(txt).toContain("/llms-full.txt");
  });
});
