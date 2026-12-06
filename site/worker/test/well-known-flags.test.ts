/** GO-KM-STEP5-WELL-KNOWN-FLAGS: /.well-known/klickymart.json, /openapi.json, and /llms-full.txt omit off-flag routes. */
import { describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { handleRequest } from "../src/router";
import wranglerToml from "../../wrangler.toml?raw";

const O = "https://example.com";
const SITE_O = (env as { SITE_ORIGIN?: string }).SITE_ORIGIN || O;
const call = (path: string, overrides: Record<string, string> = {}) =>
  handleRequest(new Request(`${O}${path}`), { ...env, ...overrides } as never);

describe("GO-KM-STEP5 flag-aware discovery", () => {
  it("keeps KM_TAKEDOWN off in wrangler.toml until DMCA agent registration is approved", () => {
    expect(wranglerToml).toContain('KM_TAKEDOWN = "off"');
    expect(wranglerToml).not.toMatch(/^KM_TAKEDOWN\s*=\s*"(on|true|1)"/m);
  });

  it("omits default-off 404 routes on SELF.fetch and omits all gated routes when their flags are off", async () => {
    // Default test env has KM_TAKEDOWN/KM_KEY_RECORDS/KM_SIGNED_RESULTS/KM_SNAPSHOT_DIGEST/PENDING_QUEUE_ENABLED off
    const defOa = await (await SELF.fetch(`${O}/openapi.json`)).json<{ paths: Record<string, unknown> }>();
    const defWk = await (await SELF.fetch(`${O}/.well-known/klickymart.json`)).json<{ endpoints: Record<string, string> }>();
    for (const p of ["/takedown", "/takedown.json", "/open-store/keys", "/open-store/head", "/open-store/binding", "/open-store/proof"]) {
      expect(defOa.paths, `default /openapi.json should omit ${p}`).not.toHaveProperty(p);
      expect(defWk.endpoints, `default /.well-known/klickymart.json should omit ${p}`).not.toHaveProperty(p);
    }

    // With every optional flag explicitly off
    const allOff = {
      KM_TAKEDOWN: "off",
      KM_KEY_RECORDS: "off",
      KM_SIGNED_RESULTS: "off",
      KM_SNAPSHOT_DIGEST: "off",
      CHECKOUT_QUOTES_ENABLED: "false",
      PENDING_QUEUE_ENABLED: "false",
      FACILITATE_ENABLED: "false",
    };
    const oa = await (await call("/openapi.json", allOff)).json<{ paths: Record<string, unknown> }>();
    const wk = await (await call("/.well-known/klickymart.json", allOff)).json<{ endpoints: Record<string, string> }>();
    const lf = await (await call("/llms-full.txt", allOff)).text();

    for (const p of ["/takedown", "/takedown.json", "/open-store/keys", "/open-store/head", "/open-store/binding", "/open-store/proof", "/landed/notes", "/pending.json"]) {
      expect(oa.paths, `/openapi.json should omit ${p}`).not.toHaveProperty(p);
      expect(wk.endpoints, `/.well-known/klickymart.json should omit ${p}`).not.toHaveProperty(p);
      expect(lf, `/llms-full.txt should omit ${p}`).not.toContain(`${SITE_O}${p}:`);
    }
    // /facilitate remains documented in /openapi.json with its 503 disabled response, but omitted from live well-known endpoints while paused
    expect(oa.paths).toHaveProperty("/facilitate");
    expect(wk.endpoints).not.toHaveProperty("/facilitate");
  });

  it("includes gated routes when their runtime flags are enabled (and requires both flags for /open-store/proof)", async () => {
    // Only KM_SNAPSHOT_DIGEST without KM_SIGNED_RESULTS must NOT advertise /open-store/proof
    const halfProof = await (await call("/openapi.json", { KM_SNAPSHOT_DIGEST: "on", KM_SIGNED_RESULTS: "off" })).json<{ paths: Record<string, unknown> }>();
    expect(halfProof.paths).not.toHaveProperty("/open-store/proof");

    const allOn = {
      KM_TAKEDOWN: "on",
      KM_KEY_RECORDS: "on",
      KM_SIGNED_RESULTS: "on",
      KM_SNAPSHOT_DIGEST: "on",
      CHECKOUT_QUOTES_ENABLED: "true",
      PENDING_QUEUE_ENABLED: "true",
      FACILITATE_ENABLED: "1",
    };
    const oa = await (await call("/openapi.json", allOn)).json<{ paths: Record<string, unknown> }>();
    const wk = await (await call("/.well-known/klickymart.json", allOn)).json<{ endpoints: Record<string, string> }>();
    const lf = await (await call("/llms-full.txt", allOn)).text();

    for (const p of ["/takedown", "/takedown.json", "/open-store/keys", "/open-store/head", "/open-store/binding", "/open-store/proof", "/landed/notes", "/pending.json", "/facilitate"]) {
      expect(oa.paths, `/openapi.json should include ${p} when enabled`).toHaveProperty(p);
      expect(wk.endpoints, `/.well-known/klickymart.json should include ${p} when enabled`).toHaveProperty(p);
      expect(lf, `/llms-full.txt should include ${p} when enabled`).toContain(`${SITE_O}${p}:`);
    }
  });
});
