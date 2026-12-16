import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";
import { computeStateReport, renderStateReportMarkdown } from "../src/state-report";

const O = "https://example.com";

describe("GO-KM-BEACON-2: /changelog, /changelog.json, and aggregate /report/state.json", () => {
  it("GET /changelog serves HTML by default and Markdown with Accept: text/markdown", async () => {
    const htmlRes = await SELF.fetch(`${O}/changelog`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    const html = await htmlRes.text();
    expect(html).toContain("<h1>Changelog.</h1>");
    expect(html).toContain("/changelog.json");
    expect(html).toContain("correction");

    const mdRes = await SELF.fetch(`${O}/changelog`, { headers: { Accept: "text/markdown" } });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-type")).toContain("text/markdown");
    const md = await mdRes.text();
    expect(md).toContain("# KlickyMart Changelog");
    expect(md).toContain("[correction]");
  });

  it("GET /changelog.json returns structured entries with license metadata", async () => {
    const r = await SELF.fetch(`${O}/changelog.json`);
    expect(r.status).toBe(200);
    const j = await r.json<{ license: { data: string }; categories: string[]; entries: { date: string; category: string; title: string; summary: string }[] }>();
    expect(j.license.data).toBe("CC0-1.0");
    expect(j.categories).toEqual(["protocol", "site", "crawl", "correction"]);
    expect(j.entries.length).toBeGreaterThanOrEqual(5);
    expect(j.entries.some((e) => e.category === "correction")).toBe(true);
  });

  it("GET /report/state.json matches /stats counts and contains zero individual merchant domains", async () => {
    const [statsRes, stateRes] = await Promise.all([
      SELF.fetch(`${O}/stats`),
      SELF.fetch(`${O}/report/state.json`),
    ]);
    expect(statsRes.status).toBe(200);
    expect(stateRes.status).toBe(200);
    const stats = await statsRes.json<{ records: number; by_status: Record<string, number>; ag_distribution: Record<string, number>; btc_histogram: Record<string, number>; pay_counts: Record<string, unknown> }>();
    const state = await stateRes.json<any>();

    expect(state.merchant_names_included).toBe(false);
    expect(state.total_stores).toBe(stats.records);
    expect(state.by_status).toEqual(stats.by_status);
    expect(state.ag_distribution).toEqual(stats.ag_distribution);
    expect(state.btc_histogram).toEqual(stats.btc_histogram);
    expect(state.pay_counts).toEqual(stats.pay_counts);
    expect(state.guest_checkout.confirmed_true + state.guest_checkout.confirmed_false + state.guest_checkout.unknown).toBe(state.total_stores);

    const rawText = JSON.stringify(state);
    const mdText = renderStateReportMarkdown(state);
    for (const merchant of ["amazon.com", "bitrefill.com", "cryptocloaks.com", "bose.com"]) {
      expect(rawText).not.toContain(merchant);
      expect(mdText).not.toContain(merchant);
    }
  });

  it("registers /changelog, /changelog.json, and /report/state.json in openapi, well-known, sitemap, and keeps /llms.txt <= 8192 bytes", async () => {
    const [oa, wk, sm, llms] = await Promise.all([
      (await SELF.fetch(`${O}/openapi.json`)).json<{ paths: Record<string, unknown> }>(),
      (await SELF.fetch(`${O}/.well-known/klickymart.json`)).json<{ endpoints: Record<string, string> }>(),
      (await SELF.fetch(`${O}/sitemap.xml`)).text(),
      (await SELF.fetch(`${O}/llms.txt`)).text(),
    ]);
    for (const p of ["/changelog", "/changelog.json", "/report/state.json"]) {
      expect(oa.paths[p], `openapi ${p}`).toBeTruthy();
      expect(wk.endpoints[p], `well-known ${p}`).toBeTruthy();
    }
    expect(sm).toContain("/changelog</loc>");
    expect(new TextEncoder().encode(llms).length).toBeLessThanOrEqual(8192);
    expect(llms).toContain("/changelog");
    expect(llms).toContain("/report/state.json");
  });

  it("computeStateReport handles empty rows safely", () => {
    const empty = computeStateReport([], "v-test", O, "2026-12-16T00:00:00Z");
    expect(empty.total_stores).toBe(0);
    expect(empty.merchant_names_included).toBe(false);
    expect(renderStateReportMarkdown(empty)).toContain("Total indexed stores:** 0");
  });
});
