/** Person page for a goods search plus a US city (or optional ZIP for shipping/tax). JSON /landed stays the data API. */
import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { normalizeMetro, resolveCityOrMetro, zipToNearestMetro } from "../src/areas";
import { renderLandedGoods } from "../src/render/pages";
import { policyShip, validZip, zipToState } from "../src/landed";

const O = "https://example.com";

type LandedRow = {
  name?: string;
  domain?: string;
  price?: number | null;
  currency?: string;
  checked_at?: string;
  landed?: { est_total?: number | null; est_total_note?: string | null };
};

describe("goods plus US city or ZIP", () => {
  it("resolves cities and maps 5-digit US ZIPs to nearest metro deterministically", () => {
    expect(resolveCityOrMetro("New York")).toBe("new-york");
    expect(resolveCityOrMetro("kansas-city")).toBe("kansas-city");
    expect(resolveCityOrMetro("St Louis")).toBe("st-louis");
    expect(resolveCityOrMetro("NotACity")).toBeNull();
    expect(zipToNearestMetro("66061")).toBe("kansas-city");
    expect(zipToNearestMetro("10001")).toBe("new-york");
    expect(zipToNearestMetro("90001")).toBe("los-angeles");
    expect(zipToNearestMetro("60601")).toBe("chicago");
    expect(zipToNearestMetro("98101")).toBe("seattle");
    expect(zipToNearestMetro("abc")).toBeNull();
  });

  it("the homepage search asks for a thing and a US city (default hint New York, not 66061) and posts to /landed", async () => {
    const h = await (await SELF.fetch(O + "/", { headers: { accept: "text/html" } })).text();
    const mark = h.indexOf('data-testid="goods-search"');
    const form = h.slice(h.lastIndexOf("<form", mark), h.indexOf('data-testid="door-online"'));
    expect(form).toContain('action="/landed"');
    expect(form).toContain('name="q"');
    expect(form).toContain('name="city"');
    expect(form).toContain('placeholder="New York"');
    expect(form).not.toContain("66061");
    expect(form).toContain('name="format" value="html"');
    expect(form).toContain("A thing plus a US city");
    expect(h).toContain("Find a store. Go yourself, or send your agent.");
  });

  it("the /report page uses New York (100 / US-NY) hints instead of 660 / US-KS", async () => {
    const h = await (await SELF.fetch(O + "/report", { headers: { accept: "text/html" } })).text();
    expect(h).toContain('placeholder="100"');
    expect(h).not.toContain('placeholder="660"');
    expect(h).toContain("US-NY");
  });

  it("city-only search shows observed prices without inventing shipping, tax, or delivered total", async () => {
    const dataRes = await SELF.fetch(O + "/landed?city=new-york&q=headphones");
    expect(dataRes.status).toBe(200);
    const data = await dataRes.json<{ zip: string | null; state: string | null; city: string; city_label: string; city_note?: string; items: LandedRow[] }>();
    expect(data.zip).toBeNull();
    expect(data.state).toBeNull();
    expect(data.city).toBe("new-york");
    expect(data.city_label).toBe("New York");
    expect(data.city_note).toContain("5-digit US ZIP");
    expect(data.items.length).toBeGreaterThan(0);

    const pageRes = await SELF.fetch(O + "/landed?city=New+York&q=headphones&format=html", { headers: { accept: "text/html" } });
    expect(pageRes.status).toBe(200);
    const h = await pageRes.text();
    expect(h).toContain("in New York.");
    expect(h).toContain("Add a 5-digit US ZIP for shipping and tax estimate.");
    expect(h).toContain("Observed by KlickyMart");
    expect(h).toContain('data-testid="goods-try-live"');
  });

  it("a 5-digit ZIP typed into city= maps to nearest city and computes shipping + tax", async () => {
    const r = await SELF.fetch(O + "/landed?city=10001&q=headphones");
    expect(r.status).toBe(200);
    const d = await r.json<{ zip: string; state: string; city: string; city_label: string }>();
    expect(d.zip).toBe("10001");
    expect(d.state).toBe("NY");
    expect(d.city).toBe("new-york");
    expect(d.city_label).toBe("New York");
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
    expect(h).not.toContain('name="nsec"');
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
      if (row.name) expect(list).toContain(row.name.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] ?? c)));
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

  it("a missing city/ZIP on the person page says what is wrong and does not invent a price", async () => {
    const r = await SELF.fetch(O + "/landed?q=headphones&format=html", { headers: { accept: "text/html" } });
    expect(r.status).toBe(400);
    const h = await r.text();
    expect(h).toContain('data-testid="goods-error"');
    expect(h).toContain("zip=");
    expect(h).not.toContain("Delivered total");
    expect(h).not.toContain('data-testid="goods-card"');
  });

  it("a placeholder ZIP (via zip= or city=) does not invent a delivered total", async () => {
    for (const qs of ["q=headphones&zip=99999&format=html", "q=headphones&city=99999&format=html"]) {
      const r = await SELF.fetch(`${O}/landed?${qs}`, { headers: { accept: "text/html" } });
      expect(r.status).toBe(400);
      const h = await r.text();
      expect(h).toContain('data-testid="goods-error"');
      expect(h).not.toContain("Delivered total");
      expect(h).not.toContain('data-testid="goods-card"');
    }
  });

  it("an empty search says nothing is on file, draws no card, and offers a one-click live Shopify Catalog check", async () => {
    const r = await SELF.fetch(O + "/landed?city=new-york&q=zzzznotarealthing&format=html", { headers: { accept: "text/html" } });
    expect(r.status).toBe(200);
    const h = await r.text();
    expect(h).toContain("Nothing on file for this search.");
    expect(h).toContain('data-testid="goods-try-live"');
    expect(h).toContain("live=1");
    expect(h).toContain("Check live Shopify Catalog (uncached)");
    expect(h).not.toContain('data-testid="goods-card"');
    expect(h).not.toContain("Delivered total");
  });

  it("format=json stays data even when the browser asks for HTML", async () => {
    const r = await SELF.fetch(O + "/landed?zip=66061&q=headphones&format=json", { headers: { accept: "text/html" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
  });

  it("badges live Shopify Catalog cards as uncached and distinguishes observed vs live counts", () => {
    const html = renderLandedGoods(
      O,
      { previewData: false, siteTip: null, landscapeReach: 0, landscapeBtc: 0 },
      {
        ok: true,
        body: {
          query: { q: "coffee", live: true },
          zip: null,
          city: "new-york",
          city_label: "New York",
          items: [
            {
              source: "shopify-catalog-live",
              name: "Medium Roast Coffee Beans",
              domain: "roaster.example",
              price: 16,
              currency: "USD",
              url: "https://roaster.example/p/coffee",
              store: { domain: "roaster.example", guest: true, pay: ["card"] },
            },
          ],
        },
      },
      { version: "test", tsMin: 0, tsMax: 0 },
    );
    expect(html).toContain("1 shown (0 observed, 1 live Shopify Catalog)");
    expect(html).toContain("Live Shopify Catalog (uncached — confirm on store page)");
    expect(html).toContain("Add a 5-digit US ZIP for shipping and tax estimate.");
    expect(html).not.toContain('data-testid="goods-try-live"');
  });
  it("maps every valid US ZIP prefix plus USPS military and Pacific territory ZIPs to a nearest metro", () => {
    expect(resolveCityOrMetro("New York")).toBe("new-york");
    expect(resolveCityOrMetro("St Louis")).toBe("st-louis");
    expect(resolveCityOrMetro("Kansas City")).toBe("kansas-city");
    expect(resolveCityOrMetro("nowhere-town")).toBeNull();
    // USPS military (AE 090-099, AA 340, AP 962-966), Pacific territories (969), and FL/KY prefixes
    expect(zipToNearestMetro("09001")).toBe("new-york");
    expect(zipToNearestMetro("09901")).toBe("new-york");
    expect(zipToNearestMetro("34001")).toBe("miami");
    expect(zipToNearestMetro("34301")).toBe("orlando");
    expect(zipToNearestMetro("34801")).toBe("miami");
    expect(zipToNearestMetro("41901")).toBe("cincinnati");
    expect(zipToNearestMetro("96201")).toBe("san-francisco");
    expect(zipToNearestMetro("96601")).toBe("san-francisco");
    expect(zipToNearestMetro("96910")).toBe("los-angeles");
    expect(zipToNearestMetro("10001")).toBe("new-york");
    expect(zipToNearestMetro("66061")).toBe("kansas-city");
    expect(zipToNearestMetro("not-a-zip")).toBeNull();
    // Exhaustive check: every 3-digit prefix accepted by validZip() resolves to a valid metro in METROS
    for (let p = 0; p <= 999; p++) {
      const z = String(p).padStart(3, "0") + "01";
      if (validZip(z)) {
        const slug = zipToNearestMetro(z);
        expect(slug, `ZIP ${z} accepted by validZip must map to a metro`).not.toBeNull();
        expect(normalizeMetro(slug)).toBe(slug);
      }
    }
  });

  it("accepts USPS military (AE/AA/AP) and Pacific territory (969) ZIPs on /landed without inventing state tax or contiguous-US shipping", async () => {
    const contigPolicy = { rules: [{ type: "free" as const, region: "contiguous-US" }] };
    expect(policyShip(contigPolicy, "NY", 50)?.usd).toBe(0);
    const cases: Array<[string, string, string]> = [
      ["09001", "AE", "new-york"],
      ["09901", "AE", "new-york"],
      ["34001", "AA", "miami"],
      ["96201", "AP", "san-francisco"],
      ["96601", "AP", "san-francisco"],
      ["96910", "GU", "los-angeles"],
    ];
    for (const [zip, expectedState, expectedMetro] of cases) {
      expect(validZip(zip), `${zip} must pass validZip`).toBe(zip);
      expect(zipToState(zip), `${zip} state`).toBe(expectedState);
      expect(policyShip(contigPolicy, expectedState, 50), `${expectedState} must not match contiguous-US shipping`).toBeNull();
      const r = await SELF.fetch(`${O}/landed?zip=${zip}&q=headphones&format=json`);
      expect(r.status, `/landed?zip=${zip}`).toBe(200);
      const j = (await r.json()) as {
        zip: string;
        state: string;
        city: string;
        items: Array<{ landed?: { state?: string; tax?: unknown; est_tax?: number | null; est_total?: number | null } }>;
      };
      expect(j.zip).toBe(zip);
      expect(j.state).toBe(expectedState);
      expect(j.city).toBe(expectedMetro);
      expect(j.items.length, `/landed?zip=${zip}&q=headphones must return items`).toBeGreaterThan(0);
      for (const item of j.items) {
        expect(item.landed, `${zip} item must carry landed object`).toBeTruthy();
        expect(item.landed!.state).toBe(expectedState);
        expect(item.landed!.tax).toBeNull();
        expect(item.landed!.est_tax).toBeNull();
        expect(item.landed!.est_total).toBeNull();
      }
    }
  });

});
