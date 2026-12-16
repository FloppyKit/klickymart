/** A blank /check domain follows Accept (HTML form vs JSON 400). It must not be edge-cached:
 *  the form is 200, so a shared key would hand that HTML to the next JSON caller for the whole TTL. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { cacheKeyFor, clearEdgeCacheMemory, setEdgeCacheEnabled } from "../src/edge-cache";
import { handleRequest, type Env } from "../src/router";

const e = env as unknown as Env;
const htmlReq = () => new Request("https://klickymart.com/check?domain=%20", { headers: { Accept: "text/html" } });
const jsonReq = () => new Request("https://klickymart.com/check?domain=%20", { headers: { Accept: "application/json" } });

describe("blank /check domain is not shared through the edge cache", () => {
  beforeEach(() => {
    clearEdgeCacheMemory();
    setEdgeCacheEnabled(true);
  });
  afterEach(() => {
    clearEdgeCacheMemory();
    setEdgeCacheEnabled(null);
  });

  it("HTML 200 first, then JSON 400, never the cached form", async () => {
    expect(cacheKeyFor(htmlReq(), e)).toBeNull();
    expect(cacheKeyFor(jsonReq(), e)).toBeNull();

    const html = await handleRequest(htmlReq(), e);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(html.headers.get("Vary")).toBe("Accept");
    const cacheControl = html.headers.get("Cache-Control") ?? "";
    expect(cacheControl).toContain("public");
    expect(html.headers.get("X-KM-Edge-Cache")).not.toBe("hit");
    expect(await html.text()).toContain('data-testid="check-prompt"');

    const json = await handleRequest(jsonReq(), e);
    expect(json.status).toBe(400);
    expect(json.headers.get("content-type")).toContain("application/json");
    expect(json.headers.get("X-KM-Edge-Cache")).not.toBe("hit");
    const body = await json.json<{ error: { code: string; param: string } }>();
    expect(body.error.code).toBe("bad_param");
    expect(body.error.param).toBe("domain");
  });
});
