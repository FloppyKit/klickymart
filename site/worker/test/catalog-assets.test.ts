import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { loadSnapshot, resetSnapshotCache } from "../src/router";
import { loadCatalogOffers, resetCatalogAssetsCache } from "../src/catalog-assets";
import { EMBEDDED_EVENTS_NDJSON, EMBEDDED_SYNTHETIC_NDJSON } from "../src/fixture-data";
import { EMBEDDED_OFFERS_NDJSON } from "../src/fixture-offers";

const SAMPLE_EVENT = JSON.stringify({
  id: "0".repeat(64),
  pubkey: "3ac44bd91d4a105a2034be7e4ede478c0f4e1ed6a2652b2748b703711b6a9a03",
  created_at: 1796000000,
  kind: 31420,
  tags: [["d", "assetshop.org"], ["status", "crawled"]],
  content: JSON.stringify({
    v: "0.5-draft",
    d: "assetshop.org",
    name: "Asset Shop",
    status: "crawled",
    ts: 1796000000,
    ag: 2,
    co: 2,
    guest: true,
    pay: ["card"],
  }),
  sig: "1".repeat(128),
});

const SAMPLE_OFFER = JSON.stringify({
  d: "assetshop.org",
  n: "Asset Test Headphones",
  b: "AssetAudio",
  p: 79.99,
  c: "USD",
  st: "in",
  cd: "new",
  u: "https://assetshop.org/p/headphones",
  me: "jsonld",
  src: "https://assetshop.org/p/headphones",
  t: "2026-12-06T00:00:00Z",
});

function mockAssets(files: Record<string, string>): Fetcher {
  return {
    fetch: async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      const body = files[url.pathname];
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(body, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    },
  } as unknown as Fetcher;
}

describe("static catalog assets (env.ASSETS)", () => {
  beforeEach(() => {
    resetSnapshotCache();
    resetCatalogAssetsCache();
  });

  it("keeps full catalog and offers out of fixture-data.ts / fixture-offers.ts", () => {
    expect(EMBEDDED_EVENTS_NDJSON).toBe("");
    expect(EMBEDDED_OFFERS_NDJSON).toBe("");
    expect(EMBEDDED_SYNTHETIC_NDJSON.length).toBeGreaterThan(0);
  });

  it("loads catalog events from env.ASSETS when USE_TEST_FIXTURES is off", async () => {
    const stubEnv = {
      ...env,
      KV: undefined,
      DB: undefined,
      USE_TEST_FIXTURES: "0",
      FIXTURE_NDJSON: "",
      PREVIEW_DATA: "0",
      ASSETS: mockAssets({
        "/_catalog/events.ndjson": SAMPLE_EVENT,
        "/_catalog/agent-native.ndjson": "",
      }),
    };
    const snap = await loadSnapshot(stubEnv as never);
    expect(snap.rows.length).toBe(1);
    expect(snap.rows[0]?.d).toBe("assetshop.org");
    expect(snap.rows[0]?.name).toBe("Asset Shop");
  });

  it("loads offers from real env.ASSETS binding and caches them per isolate", async () => {
    const offers = await loadCatalogOffers(env as never);
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.some((o) => o.d === "bose.com")).toBe(true);
  });

  it("loads offers from mocked env.ASSETS and returns [] cleanly when ASSETS is absent", async () => {
    expect(await loadCatalogOffers({})).toEqual([]);
    const offers = await loadCatalogOffers({ ASSETS: mockAssets({ "/_catalog/offers.ndjson": SAMPLE_OFFER }) });
    expect(offers.length).toBe(1);
    expect(offers[0]?.d).toBe("assetshop.org");
    expect(offers[0]?.p).toBe(79.99);
  });
});
