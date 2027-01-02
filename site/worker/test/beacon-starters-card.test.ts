import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";

const O = "https://example.com";

describe("GO-KM-BEACON-3: /.well-known/agent-card.json and compact /llms.txt", () => {
  it("GET /.well-known/agent-card.json returns compact (< 2 KB) discovery JSON", async () => {
    const r = await SELF.fetch(`${O}/.well-known/agent-card.json`);
    expect(r.status).toBe(200);
    const txt = await r.text();
    expect(new TextEncoder().encode(txt).length).toBeLessThan(2048);
    const j = JSON.parse(txt);
    expect(j.name).toBe("KlickyMart");
    expect(j.description).not.toMatch(/Read-only/);
    expect(j.description).toMatch(/Streamable HTTP/);
    expect(j.description).toMatch(/rate-limited/);
    expect(j.authentication.schemes).toContain("none");
    expect(j.endpoints.mcp).toMatch(/\/mcp$/);
    expect(j.endpoints.llms_txt).toMatch(/\/llms\.txt$/);
    expect(j.endpoints.openapi).toMatch(/\/openapi\.json$/);
    expect(j.endpoints.klickymart_well_known).toMatch(/\/\.well-known\/klickymart\.json$/);
  });

  it("registers /.well-known/agent-card.json in OpenAPI and /.well-known/klickymart.json, keeping /llms.txt <= 8192 bytes", async () => {
    const [oa, wk, llms] = await Promise.all([
      (await SELF.fetch(`${O}/openapi.json`)).json<{ paths: Record<string, unknown> }>(),
      (await SELF.fetch(`${O}/.well-known/klickymart.json`)).json<{ endpoints: Record<string, string> }>(),
      (await SELF.fetch(`${O}/llms.txt`)).text(),
    ]);
    expect(oa.paths["/.well-known/agent-card.json"]).toBeTruthy();
    expect(wk.endpoints["/.well-known/agent-card.json"]).toMatch(/\/\.well-known\/agent-card\.json$/);
    expect(new TextEncoder().encode(llms).length).toBeLessThanOrEqual(8192);
  });
});
