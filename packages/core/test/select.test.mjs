import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectBestCrawlEvents } from "../dist/trusted-crawlers.js";

describe("selectBestCrawlEvents", () => {
  it("ignores keys outside the list even when they are newer", () => {
    const trusted = "aa".repeat(32);
    const sybil = "bb".repeat(32);
    const winners = selectBestCrawlEvents([
      { id: "ff".repeat(32), pubkey: sybil, created_at: 9_000, d: "shop.example" },
      { id: "11".repeat(32), pubkey: trusted, created_at: 10, d: "shop.example" },
    ], [trusted]);
    assert.equal(winners.get("shop.example").pubkey, trusted);
  });

  it("lets list index 0 beat a newer index 1", () => {
    const a = "aa".repeat(32);
    const b = "bb".repeat(32);
    const winners = selectBestCrawlEvents([
      { id: "22".repeat(32), pubkey: b, created_at: 9_000, d: "shop.example" },
      { id: "11".repeat(32), pubkey: a, created_at: 10, d: "shop.example" },
    ], [a, b]);
    assert.equal(winners.get("shop.example").pubkey, a);
  });
});
