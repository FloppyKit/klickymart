import { describe, it, expect } from "vitest";
import { ingestFromNdjsonText } from "../../src/ingest";
import { rowsToSnapshot } from "../../src/index-mem";
import { EMBEDDED_EVENTS_NDJSON } from "../../src/fixture-data";
import { buildKlickymartWellKnown, buildNostrWellKnown } from "../../src/agent-capabilities";
import { buildSummaryJson } from "../../src/summary-json";
import { NOSTR_KIND_CRAWL_RECORD } from "../../src/nostr-kinds";
import { verifyNostr31420Event } from "../../src/nostr-verify";

const CRAWLER_HEX = "3ac44bd91d4a0544403a0dfe4edc468c0f4e1ec8a26f2b2f58e979abe34d3242"; // secret-scan: allow (public crawler pubkey)
const CRAWLER_NPUB = "npub18tzyhkgafgz5gsp6phlyahzx3s85u8kg5fhjkt6ca9u6hc6dxfpqe6z979";

// Node pool: workerd's inspector WebSocket is capped at 32 MiB, so the full
// embed cannot be imported inside vitest-pool-workers after ~batch 58.
const EMBEDDED_INGEST_MS = 30_000;

async function embeddedSnapshot() {
  const { rows } = await ingestFromNdjsonText(EMBEDDED_EVENTS_NDJSON, {
    verifyEvents: true,
    allowSynthetic: false,
    contentHash: "agent-access-test",
  });
  return rowsToSnapshot([...rows.values()], "events-test", "nostr");
}

describe("agent capabilities (embedded events)", () => {
  it("well-known klickymart lists endpoints, schema, relays, npub only", async () => {
    const snap = await embeddedSnapshot();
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
    const snap = await embeddedSnapshot();
    const nip05 = buildNostrWellKnown(snap);
    expect(nip05.names.bot).toBe(CRAWLER_HEX);
  }, EMBEDDED_INGEST_MS);

  it("summary.json counts by status and btc grade", async () => {
    const snap = await embeddedSnapshot();
    const summary = buildSummaryJson(snap);
    expect(summary.records).toBe(3655); // 3605 main map (incl. 50 BTC Map first-50, 143 pending-queue, 50 BTC Map batch 2, 50 BTC Map batch 3, 50 BTC Map batch 4, 50 BTC Map batch 5, 50 BTC Map batch 6, 50 BTC Map batch 7, 50 BTC Map batch 8, 50 BTC Map batch 9, 50 BTC Map batch 10, 50 BTC Map batch 11, 50 BTC Map batch 12, 50 BTC Map batch 13, 50 BTC Map batch 14, 50 BTC Map batch 15, 50 BTC Map batch 16, 50 BTC Map batch 17, 50 BTC Map batch 18, 50 BTC Map batch 19, 50 BTC Map batch 20, 50 BTC Map batch 21, 50 BTC Map batch 22, 50 BTC Map batch 23, 50 BTC Map batch 24, 50 BTC Map batch 25, 50 BTC Map batch 26, 50 BTC Map batch 27, 50 BTC Map batch 28, 50 BTC Map batch 29, 50 BTC Map batch 30, 50 BTC Map batch 31, 50 BTC Map batch 32, 50 BTC Map batch 33, 50 BTC Map batch 34, 50 BTC Map batch 35, 50 BTC Map batch 36, 50 BTC Map batch 37, 50 BTC Map batch 38, 50 BTC Map batch 39, 50 BTC Map batch 40, 50 BTC Map batch 41, 50 BTC Map batch 42, 50 BTC Map batch 43, 49 BTC Map batch 44, 50 BTC Map batch 45, 50 BTC Map batch 46, 50 BTC Map batch 47, 50 BTC Map batch 48, 50 BTC Map batch 49, 50 BTC Map batch 50, 50 BTC Map batch 51, 50 BTC Map batch 52, 50 BTC Map batch 53, 50 BTC Map batch 54, 50 BTC Map batch 55, 50 BTC Map batch 56, 50 BTC Map batch 57, 50 BTC Map batch 58, 50 BTC Map batch 59, 50 BTC Map batch 60, 50 BTC Map batch 61, 50 BTC Map batch 62) + 50 path2 batch 1
    expect(summary.by_status.crawled).toBeGreaterThan(0);
    expect(summary.by_btc_grade["0"]).toBeGreaterThanOrEqual(0);
    expect(summary.version).toBe("events-test");
    expect(summary.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  }, EMBEDDED_INGEST_MS);
});

describe("nostr verify", () => {
  it("accepts first signed embedded event", () => {
    const line = EMBEDDED_EVENTS_NDJSON.split("\n").find((l) => l.trim())!;
    const ev = JSON.parse(line);
    expect(verifyNostr31420Event(ev)).toEqual({ ok: true });
  });

  it("rejects tampered signature", () => {
    const line = EMBEDDED_EVENTS_NDJSON.split("\n").find((l) => l.trim())!;
    const ev = JSON.parse(line);
    ev.sig = "0".repeat(128);
    const r = verifyNostr31420Event(ev);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/signature|bad/i);
  });

  // Same full-map verify as the summary count. 30s covers later batches.
  it("ingests 250 verified embedded events", async () => {
    const { rows, report } = await ingestFromNdjsonText(EMBEDDED_EVENTS_NDJSON, {
      verifyEvents: true,
      allowSynthetic: false,
      contentHash: "test-events",
    });
    expect(rows.size).toBe(3655);
    expect(report.rejected.length).toBe(0);
  }, EMBEDDED_INGEST_MS);
});
