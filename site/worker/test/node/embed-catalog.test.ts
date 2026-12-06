import { readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { buildKlickymartWellKnown, buildNostrWellKnown } from "../../src/agent-capabilities";
import { buildSummaryJson } from "../../src/summary-json";
import { ingestFromNdjsonText } from "../../src/ingest";
import { rowsToSnapshot } from "../../src/index-mem";
import { NOSTR_KIND_CRAWL_RECORD } from "../../src/nostr-kinds";
import { verifyNostr31420Event } from "../../src/nostr-verify";

const here = dirname(fileURLToPath(import.meta.url));
const siteRoot = join(here, "..", "..", "..");
const repoRoot = join(siteRoot, "..");
const catalogDir = join(siteRoot, "public", "_catalog");

const CRAWLER_HEX = "3ac44bd91d4a0544403a0dfe4edc468c0f4e1ec8a26f2b2f58e979abe34d3242"; // secret-scan: allow (public crawler pubkey)
const CRAWLER_NPUB = "npub18tzyhkgafgz5gsp6phlyahzx3s85u8kg5fhjkt6ca9u6hc6dxfpqe6z979";
const EMBEDDED_INGEST_MS = 30_000;

function readCatalogEvents(): string {
  return readFileSync(join(catalogDir, "events.ndjson"), "utf8").trim();
}

function expectedUniqueCatalogDomains(): number {
  const domains = new Set<string>();
  for (const name of ["events.ndjson", "events.path2-batch1.ndjson"]) {
    const raw = readFileSync(join(repoRoot, "data", name), "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line) as { tags?: string[][] };
      const d = ev.tags?.find((t) => t[0] === "d")?.[1];
      if (d) domains.add(d);
    }
  }
  return domains.size;
}

async function catalogSnapshot() {
  const { rows } = await ingestFromNdjsonText(readCatalogEvents(), {
    verifyEvents: true,
    allowSynthetic: false,
    contentHash: "agent-access-test",
  });
  return rowsToSnapshot([...rows.values()], "events-test", "nostr");
}

describe("externalized catalog assets (build-generated)", () => {
  it("keeps fixture-data.ts (<64 KB) and fixture-offers.ts (<2 KB) out of the Worker JS bundle", () => {
    const fixtureDataSize = statSync(join(siteRoot, "worker/src/fixture-data.ts")).size;
    const fixtureOffersSize = statSync(join(siteRoot, "worker/src/fixture-offers.ts")).size;
    expect(fixtureDataSize).toBeLessThan(64 * 1024);
    expect(fixtureOffersSize).toBeLessThan(2 * 1024);
    const manifest = JSON.parse(readFileSync(join(catalogDir, "manifest.json"), "utf8")) as {
      verified_at_build: boolean;
      events_count: number;
      agent_native_count: number;
      offers_count: number;
    };
    expect(manifest.verified_at_build).toBe(true);
    expect(manifest.events_count).toBeGreaterThanOrEqual(3555);
    expect(manifest.agent_native_count).toBe(185);
    expect(manifest.offers_count).toBeGreaterThan(0);
  });

  it("well-known klickymart lists endpoints, schema, relays, npub only", async () => {
    const snap = await catalogSnapshot();
    const doc = buildKlickymartWellKnown("https://klickymart.com", snap, {
      contact: "bot@klickymart.com",
      relayUrlsRaw: "wss://relay.damus.io,wss://nos.lol,wss://relay.primal.net",
    }) as {
      record_schema_version: string;
      nostr_kinds: { crawl_record: number };
      endpoints: Record<string, string>;
      relays: string[];
      crawler: { npub: string };
    };
    expect(doc.record_schema_version).toBe("0.5-draft");
    expect(doc.nostr_kinds.crawl_record).toBe(NOSTR_KIND_CRAWL_RECORD);
    expect(doc.endpoints["/q"]).toBe("https://klickymart.com/q");
    expect(doc.endpoints["/summary.json"]).toBe("https://klickymart.com/summary.json");
    expect(doc.relays).toEqual(["wss://relay.damus.io", "wss://nos.lol", "wss://relay.primal.net"]);
    expect(doc.crawler.npub).toBe(CRAWLER_NPUB);
    expect(JSON.stringify(doc)).not.toContain(CRAWLER_HEX);
  }, EMBEDDED_INGEST_MS);

  it("nostr.json maps bot to crawler hex", async () => {
    const snap = await catalogSnapshot();
    const nip05 = buildNostrWellKnown(snap);
    expect(nip05.names.bot).toBe(CRAWLER_HEX);
  }, EMBEDDED_INGEST_MS);

  it("summary.json counts match source data files with no dropped stores", async () => {
    const snap = await catalogSnapshot();
    const summary = buildSummaryJson(snap);
    const expected = expectedUniqueCatalogDomains();
    expect(expected).toBeGreaterThanOrEqual(3605);
    expect(summary.records).toBe(expected);
    expect(summary.by_status.crawled).toBeGreaterThan(0);
    expect(summary.by_btc_grade["0"]).toBeGreaterThanOrEqual(0);
    expect(summary.version).toBe("events-test");
    expect(summary.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  }, EMBEDDED_INGEST_MS);
});

describe("nostr verify", () => {
  it("accepts first signed catalog event", () => {
    const line = readCatalogEvents().split("\n").find((l) => l.trim())!;
    const ev = JSON.parse(line);
    expect(verifyNostr31420Event(ev)).toEqual({ ok: true });
  });

  it("rejects tampered signature", () => {
    const line = readCatalogEvents().split("\n").find((l) => l.trim())!;
    const ev = JSON.parse(line);
    ev.sig = "0".repeat(128);
    const r = verifyNostr31420Event(ev);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/signature|bad/i);
  });

  it("ingests 100% of verified static catalog events with zero rejections", async () => {
    const { rows, report } = await ingestFromNdjsonText(readCatalogEvents(), {
      verifyEvents: true,
      allowSynthetic: false,
      contentHash: "test-events",
    });
    const expected = expectedUniqueCatalogDomains();
    expect(rows.size).toBe(expected);
    expect(report.rejected.length).toBe(0);
  }, EMBEDDED_INGEST_MS);
});
