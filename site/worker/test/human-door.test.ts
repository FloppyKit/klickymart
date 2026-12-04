/** Person page for a goods search plus a ZIP. JSON /landed stays the data API. */
import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";

const O = "https://example.com";

type LandedRow = {
  name?: string;
  domain?: string;
  price?: number | null;
  currency?: string;
  checked_at?: string;
  landed?: { est_total?: number | null; est_total_note?: string | null };
};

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
    expect(h).toContain("Find a store. Go yourself, or send your agent.");
  });

  it("format=html is a card for each row, and a plain GET stays JSON", async () => {
    const url = O + "/landed?zip=66061&q=headphones";
    const dataRes = await SELF.fetch(url);
    expect(dataRes.status).toBe(200);
    expect(dataRes.headers.get("content-type")).toContain("application/json");
    const data = await dataRes.json<{ items: LandedRow[] }>();
    expect(Array.isArray(data.items)).toBe(true);
    expect(data.items.length).toBeGreaterThan(0);

    const pageRes = await SELF.fetch(url + "&format=html", { headers: { accept: "text/html" } });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("content-type")).toContain("text/html");
    const h = await pageRes.text();
    expect(h).toContain('data-testid="goods-list"');
    expect(h).toContain("Order is not paid placement");
    expect(h).toContain("KlickyMart does not take payment");
    expect(h).not.toContain("name=\"nsec\"");
    const listAt = h.indexOf('data-testid="goods-list"');
    const list = h.slice(listAt, h.indexOf("</ul>", listAt));
    expect(list).not.toContain("<img");
    expect(list).toContain('data-testid="goods-pic"');
    expect(list).toContain("No picture on file.");
    expect(list).toContain(">Shipping</dt>");
    expect(list).toContain(">Tax</dt>");
    expect(list).toContain(">Delivered total</dt>");
    expect(list).toContain(">Checkout</dt>");
    expect(list).toContain(">Pay</dt>");
    expect(list).toContain("Open store");
    expect(list).toContain("Send agent");
    expect(list).toContain('data-testid="goods-card"');
    for (const row of data.items) {
      if (row.name) expect(list).toContain(row.name.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c] ?? c)));
      if (typeof row.price === "number") {
        const cur = row.currency ? row.currency : "USD";
        expect(list).toContain(cur === "USD" ? `$${row.price.toFixed(2)}` : `${row.price.toFixed(2)} ${cur}`);
      }
      else expect(list).toContain("Price not observed");
      if (row.landed && typeof row.landed.est_total === "number") {
        expect(list).toContain(`$${row.landed.est_total.toFixed(2)}`);
      } else {
        const note = row.landed?.est_total_note || "No delivered total. Shipping or tax was not observed.";
        expect(list).toContain(note);
      }
      if (typeof row.checked_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(row.checked_at)) {
        expect(list).toContain(`seen ${row.checked_at.slice(0, 10)}`);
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
    expect(h).not.toContain('data-testid="goods-card"');
  });

  it("a placeholder ZIP does not invent a delivered total", async () => {
    const r = await SELF.fetch(O + "/landed?q=headphones&zip=99999&format=html", { headers: { accept: "text/html" } });
    expect(r.status).toBe(400);
    const h = await r.text();
    expect(h).toContain('data-testid="goods-error"');
    expect(h).not.toContain("Delivered total");
    expect(h).not.toContain('data-testid="goods-card"');
  });

  it("an empty search says nothing is on file and does not draw a card", async () => {
    const r = await SELF.fetch(O + "/landed?zip=66061&q=zzzznotarealthing&format=html", { headers: { accept: "text/html" } });
    expect(r.status).toBe(200);
    const h = await r.text();
    expect(h).toContain("Nothing on file for this search.");
    expect(h).not.toContain('data-testid="goods-card"');
    expect(h).not.toContain("Delivered total");
  });

  it("format=json stays data even when the browser asks for HTML", async () => {
    const r = await SELF.fetch(O + "/landed?zip=66061&q=headphones&format=json", { headers: { accept: "text/html" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
  });
});
