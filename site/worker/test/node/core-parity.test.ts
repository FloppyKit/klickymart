/** GO-KM-PHASE4A-COMMUNITY-NODE: zero-Cloudflare Node tests for packages/core
 * and exact parity with site/worker query/alternatives/check behavior. */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CRAWLER_PUBKEY_HEX,
  checkDomainCore,
  findAlternatives as coreFindAlternatives,
  normalize,
  parseTrustedCrawlers,
  querySnapshot as coreQuerySnapshot,
  rowsToSnapshot,
  selectBestCrawlEvents,
  validateQueryParams as coreValidateQueryParams,
} from "../../../../packages/core/src/index";
import {
  querySnapshot as siteQuerySnapshot,
  validateQueryParams as siteValidateQueryParams,
} from "../../src/query";
import { findAlternatives as siteFindAlternatives } from "../../src/alternatives";

const CORE_SRC = path.resolve(__dirname, "../../../../packages/core/src");

function makeSampleSnapshot() {
  const rawRecords = [
    {
      v: "0.5-draft",
      d: "audiogear.example",
      name: "Audio Gear",
      status: "crawled",
      ts: 1796900000,
      ag: 3,
      co: 3,
      guest: true,
      tos: "ok",
      btc: 4,
      pay: ["ln", "btc", "card"],
      pay_online: ["ln", "btc", "card"],
      cat: ["electronics"],
      category: ["electronics"],
      sub: ["audio"],
    },
    {
      v: "0.5-draft",
      d: "bookshop.example",
      name: "Book Shop",
      status: "crawled",
      ts: 1796900000,
      ag: 2,
      co: 2,
      guest: false,
      tos: "ok",
      btc: 0,
      pay: ["card"],
      pay_online: ["card"],
      cat: ["books"],
      category: ["books"],
      sub: [],
    },
    {
      v: "0.5-draft",
      d: "walled.example",
      name: "Walled Shop",
      status: "blocked-tos",
      ts: 1796900000,
      ag: 0,
      co: 0,
      guest: null,
      tos: "disallow",
      btc: null,
      pay: [],
      pay_online: [],
      cat: ["electronics"],
      category: ["electronics"],
      sub: ["audio"],
    },
  ];
  const rows = rawRecords.map((r) => {
    const res = normalize(r, "test", 1796900000);
    if (!res.ok) throw new Error(res.reason);
    return res.row;
  });
  return rowsToSnapshot(rows, "test-v1", "test");
}

describe("packages/core runtime isolation and parity", () => {
  it("has zero Cloudflare, Wrangler, D1, KV, or Node-fs imports inside packages/core/src", () => {
    const files = fs.readdirSync(CORE_SRC).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(10);
    const forbidden = /cloudflare:|D1Database|KVNamespace|DurableObject|ExecutionContext|Fetcher|node:fs|node:http|node:sqlite|site\/worker/;
    for (const file of files) {
      const content = fs.readFileSync(path.join(CORE_SRC, file), "utf8");
      expect(content, `forbidden runtime dependency in packages/core/src/${file}`).not.toMatch(forbidden);
    }
  });

  it("matches site/worker querySnapshot and findAlternatives identically on core filters", () => {
    const snap = makeSampleSnapshot();
    const sp = new URLSearchParams("pay_group=lightning&guest=1&reachable=1");
    const cv = coreValidateQueryParams(sp);
    const sv = siteValidateQueryParams(sp);
    expect(cv.ok).toBe(true);
    expect(sv.ok).toBe(true);
    if (cv.ok && sv.ok) {
      const cr = coreQuerySnapshot(snap, cv.params);
      const sr = siteQuerySnapshot(snap, sv.params);
      expect(cr.total).toBe(sr.total);
      expect(cr.items.map((r) => r.d)).toEqual(sr.items.map((r) => r.d));
      expect(cr.items.map((r) => r.d)).toEqual(["audiogear.example"]);
    }

    const ca = coreFindAlternatives(snap, "http://127.0.0.1:8787", { category: "headphones", pay: "lightning" });
    const sa = siteFindAlternatives(snap, "http://127.0.0.1:8787", { category: "headphones", pay: "lightning" });
    expect(ca.ok).toBe(true);
    expect(sa.ok).toBe(true);
    if (ca.ok && sa.ok) {
      expect(ca.body.items.map((i) => i.d)).toEqual(sa.body.items.map((i) => i.d));
      expect(ca.body.items.map((i) => i.d)).toEqual(["audiogear.example"]);
    }

    const chk = checkDomainCore(snap, "https://www.audiogear.example/product/1", "http://127.0.0.1:8787");
    expect(chk.ok).toBe(true);
    if (chk.ok) {
      expect(chk.body.domain).toBe("audiogear.example");
      expect(chk.body.verdict).toBe("reachable");
    }
  });

  it("selectBestCrawlEvents enforces Sybil allowlist, NIP-01 lowest-id tie-break, and trust-list priority", () => {
    const pk1 = "a".repeat(64);
    const pk2 = "b".repeat(64);
    const sybil = "c".repeat(64);
    expect(parseTrustedCrawlers("", true)).toEqual([DEFAULT_CRAWLER_PUBKEY_HEX]);
    expect(parseTrustedCrawlers(`${pk1}, invalid, ${pk2}`)).toEqual([pk1, pk2]);

    const events = [
      // Same pubkey + exact same created_at tie -> lowest id ("0001...") must win
      { id: "ffff" + "0".repeat(60), pubkey: pk1, created_at: 1000, d: "tie.example" },
      { id: "0001" + "0".repeat(60), pubkey: pk1, created_at: 1000, d: "tie.example" },
      // Untrusted Sybil with newer timestamp -> must be ignored
      { id: "0000" + "0".repeat(60), pubkey: sybil, created_at: 999999, d: "tie.example" },
      { id: "0002" + "0".repeat(60), pubkey: sybil, created_at: 999999, d: "sybil-only.example" },
      // Cross-crawler conflict: pk2 has newer timestamp, but pk1 is first in operator trust list -> pk1 wins
      { id: "1111" + "0".repeat(60), pubkey: pk2, created_at: 5000, d: "tie.example" },
      // Domain only covered by pk2 -> accepted
      { id: "2222" + "0".repeat(60), pubkey: pk2, created_at: 5000, d: "secondary.example" },
    ];

    const winners = selectBestCrawlEvents(events, [pk1, pk2]);
    expect([...winners.keys()].sort()).toEqual(["secondary.example", "tie.example"]);
    expect(winners.get("tie.example")?.id).toBe("0001" + "0".repeat(60));
    expect(winners.get("secondary.example")?.pubkey).toBe(pk2);
  });
});
