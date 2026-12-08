import { describe, it, expect } from "vitest";
import { parseRecordLine } from "../src/nostr-record-source";
import { LEGACY_CRAWL_NAMESPACES, NIP_CRAWL_NAMESPACE, NOSTR_KIND_CRAWL_RECORD } from "../src/nostr-kinds";

describe("Nostr31420 NDJSON", () => {
  it("parses plain record lines", () => {
    const rec = parseRecordLine('{"d":"a.com","status":"crawled","ts":1,"v":"0.3-draft"}');
    expect(rec?.d).toBe("a.com");
  });

  it("parses kind 31420 events with canonical klickymart namespace", () => {
    const event = {
      id: "abc",
      pubkey: "dead",
      sig: "beef",
      kind: NOSTR_KIND_CRAWL_RECORD,
      tags: [["d", "shop.test"], ["t", "shopping"], ["L", NIP_CRAWL_NAMESPACE], ["l", "status:crawled", NIP_CRAWL_NAMESPACE]],
      content: JSON.stringify({
        d: "shop.test",
        status: "crawled",
        ts: 1793292000,
        v: "0.5-draft",
      }),
    };
    const rec = parseRecordLine(JSON.stringify(event));
    expect(rec?.d).toBe("shop.test");
    expect(rec?.event_id).toBe("abc");
    expect(rec?.pubkey).toBe("dead");
  });

  it("retains read compatibility for legacy nip-xx kind 31420 events during migration", () => {
    const event = {
      id: "abc2",
      pubkey: "dead",
      sig: "beef",
      kind: NOSTR_KIND_CRAWL_RECORD,
      tags: [["d", "legacy.test"], ["t", "shopping"], ["L", LEGACY_CRAWL_NAMESPACES[0]]],
      content: JSON.stringify({
        d: "legacy.test",
        status: "crawled",
        ts: 1793292000,
        v: "0.3-draft",
      }),
    };
    const rec = parseRecordLine(JSON.stringify(event));
    expect(rec?.d).toBe("legacy.test");
    expect(rec?.event_id).toBe("abc2");
  });

  it("rejects kind 31420 events carrying only an unknown NIP-32 L namespace", () => {
    const event = {
      id: "abc3",
      pubkey: "dead",
      sig: "beef",
      kind: NOSTR_KIND_CRAWL_RECORD,
      tags: [["d", "bad.test"], ["L", "unknown-ns"]],
      content: JSON.stringify({ d: "bad.test", status: "crawled", ts: 1793292000, v: "0.5-draft" }),
    };
    expect(() => parseRecordLine(JSON.stringify(event))).toThrow(/unsupported NIP-32 L namespace/);
  });
});
