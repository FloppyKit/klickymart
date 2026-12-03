/** Person page for a goods search plus a ZIP. JSON /landed stays the data API. */
import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";

const O = "https://example.com";

describe("goods plus ZIP", () => {
  it("the homepage search asks for a thing and a ZIP and posts to the person page", async () => {
    const h = await (await SELF.fetch(O + "/", { headers: { accept: "text/html" } })).text();
    const mark = h.indexOf('data-testid="goods-search"');
    const form = h.slice(h.lastIndexOf("<form", mark), h.indexOf('data-testid="door-online"'));
    expect(form).toContain('action="/landed"');
    expect(form).toContain('name="q"');
    expect(form).toContain('name="zip"');
    expect(form).toContain('name="format" value="html"');
    expect(form).toContain("A thing plus a US ZIP");
  });

  it("format=html is a page of the same rows, and a plain GET stays JSON", async () => {
    const url = O + "/landed?zip=66061&q=headphones";
    const dataRes = await SELF.fetch(url);
    expect(dataRes.status).toBe(200);
    expect(dataRes.headers.get("content-type")).toContain("application/json");
    const data = await dataRes.json<{ items: { name?: string; domain?: string; price?: number; landed?: { est_total?: number | null } }[] }>();
    expect(Array.isArray(data.items)).toBe(true);

    const pageRes = await SELF.fetch(url + "&format=html", { headers: { accept: "text/html" } });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("content-type")).toContain("text/html");
    const h = await pageRes.text();
    expect(h).toContain('data-testid="goods-list"');
    expect(h).toContain("Order is not paid placement");
    expect(h).toContain("KlickyMart does not take payment");
    expect(h).not.toContain("name=\"nsec\"");
    if (data.items.length === 0) {
      expect(h).toContain("Nothing on file for this search.");
    } else {
      const first = data.items[0]!;
      if (first.name) expect(h).toContain(first.name.replace(/[&<>"]/g, ""));
      expect(h).toContain("Open store");
      expect(h).toContain("Send agent");
      expect(h).toContain("No picture on file.");
      for (const row of data.items) {
        if (row.landed && row.landed.est_total == null) {
          expect(h).toContain("data-testid=\"goods-total\"");
        }
      }
    }
  });

  it("a missing ZIP on the person page says what is wrong and does not invent a price", async () => {
    const r = await SELF.fetch(O + "/landed?q=headphones&format=html", { headers: { accept: "text/html" } });
    expect(r.status).toBe(400);
    const h = await r.text();
    expect(h).toContain('data-testid="goods-error"');
    expect(h).toContain("zip=");
    expect(h).not.toContain("Delivered total");
  });

  it("format=json stays data even when the browser asks for HTML", async () => {
    const r = await SELF.fetch(O + "/landed?zip=66061&q=headphones&format=json", { headers: { accept: "text/html" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
  });
});
