/** GO-KM-DOORS: two shelves. Online shops stay the agent default; the in-person shelf (/local) is findable
 *  by agents and finishes with a person, which is why it sits on the local shelf. Copy and routes only: an
 *  empty local shelf, no stall data, no scoring, no rank, no open-store flag. */
import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";

const O = "https://example.com";
const html = async (p: string) => (await SELF.fetch(O + p, { headers: { accept: "text/html" } })).text();

describe("home: two doors", () => {
  it("title and h1 are the two-door line, and the story line, defs and search are kept", async () => {
    const h = await html("/");
    expect(h).toContain("<h1>Find a store. Go yourself, or send your agent.</h1>");
    expect(h).toContain("<title>Find a store. Go yourself, or send your agent. · KlickyMart</title>");
    expect(h).not.toContain("Where agents shop");
    for (const s of ['data-testid="story-line"', 'data-testid="def-signed-records"', 'data-testid="def-let-agents-in"', 'data-testid="def-btc-private"', 'id="q"']) {
      expect(h, s).toContain(s);
    }
  });

  it("Door A (Online shops) is the agent default and links /check and /q", async () => {
    const h = await html("/");
    expect(h).toContain('data-testid="door-online"');
    const doorA = h.slice(h.indexOf('data-testid="door-online"'), h.indexOf('data-testid="door-local"'));
    expect(doorA).toContain("Online shops");
    expect(doorA).toContain("Look it up yourself, or send your agent. This is the default map.");
    expect(doorA).toContain('href="/check"');
    expect(doorA).toContain('href="/q"');
    // The doors sit inside the hero, after the search form.
    expect(h.indexOf('id="q"')).toBeLessThan(h.indexOf('data-testid="door-online"'));
    const heroStart = h.indexOf('class="km-hero km-hero-panel km-home-hero"');
    expect(heroStart).toBeGreaterThan(-1);
    expect(h.lastIndexOf('data-testid="door-local"')).toBeLessThan(h.indexOf('<div class="km-home-scene-gap"'));
  });

  it("Door B (Meet in person) links the local shelf and says a person finishes", async () => {
    const h = await html("/");
    expect(h).toContain('data-testid="door-local"');
    const doorB = h.slice(h.indexOf('data-testid="door-local"'), h.indexOf('data-testid="home-claim"'));
    expect(doorB).toContain("Meet in person");
    expect(doorB).toContain("Agents can find these. A person has to show up to finish.");
    expect(doorB).toContain('href="/local"');
  });

  it("claim line points at /claim and says ownership does not move rank", async () => {
    const h = await html("/");
    const claim = h.slice(h.indexOf('data-testid="home-claim"'));
    expect(claim).toContain('href="/claim"');
    expect(claim.slice(0, 260)).toContain("Ownership only; it does not move rank.");
  });

  it("keeps the store list, quick filters and the check/alternatives forms, with human labels", async () => {
    const h = await html("/");
    for (const s of ["km-home-list", "km-home-quick", 'data-testid="check-form"', 'data-testid="alt-form"', 'class="km-awning"']) {
      expect(h, s).toContain(s);
    }
    const check = h.slice(h.indexOf('<section class="km-section km-home-forms">'), h.indexOf('data-testid="check-result"'));
    expect(check).toContain('action="/check"');
    expect(check).toContain("Check a store");
    const alt = h.slice(h.indexOf('data-testid="alt-form"'));
    expect(alt).toContain('data-testid="alt-form"');
    expect(alt).toContain("Find another store");
    expect(h).toContain('method="get" action="/alternatives" data-testid="alt-form"');
  });

  it("the staff card says FOR AGENTS and keeps the HTTP / MCP / NDJSON examples", async () => {
    const h = await html("/");
    expect(h).not.toContain("STAFF ONLY");
    expect(h).toContain('<p class="km-staff-label">FOR AGENTS</p>');
    const card = h.slice(h.indexOf('class="km-section km-agents km-staff"'));
    for (const s of ["HTTP", "MCP", "/export.ndjson", "/mcp"]) expect(card, s).toContain(s);
  });
});

describe("/local: the in-person shelf", () => {
  it("is a 200 HTML page with the wall and the empty state", async () => {
    const r = await SELF.fetch(O + "/local", { headers: { accept: "text/html" } });
    expect(r.status).toBe(200);
    const h = await r.text();
    expect(h).toContain("<h1>Meet in person.</h1>");
    expect(h).toContain('data-testid="local-wall"');
    expect(h).toContain("Agents can find these. A person has to show up to finish.");
    expect(h).toContain('data-testid="local-empty"');
    expect(h).toContain("No stalls listed yet.");
    // Empty by design: no stall rows, no list, no sort, no tips/reviews.
    expect(h).not.toContain("km-result-row");
    expect(h).not.toContain("<table");
    expect(h).not.toContain("km-quick");
  });

  it("is in the primary nav, marked current only on /local", async () => {
    const local = await html("/local");
    const nav = local.slice(local.indexOf('class="km-nav"'), local.indexOf("</nav>"));
    expect(nav).toContain('href="/local"');
    expect(nav).toMatch(/<a href="\/local" aria-current="page">Local<\/a>/);
    // The nav order is Search, Local, Dashboard, ...: online search still leads.
    expect(nav.indexOf('href="/"')).toBeLessThan(nav.indexOf('href="/local"'));
    for (const p of ["/", "/about", "/claim"]) {
      const other = await html(p);
      const otherNav = other.slice(other.indexOf('class="km-nav"'), other.indexOf("</nav>"));
      expect(otherNav, p).toContain('href="/local"');
      expect(otherNav, p).not.toContain('href="/local" aria-current="page"');
    }
  });

  it("/local.json returns the wall and an empty items list", async () => {
    const r = await SELF.fetch(O + "/local.json");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    const j = await r.json<{ ok: boolean; shelf: string; items: unknown[]; wall: string }>();
    expect(j).toEqual({ ok: true, shelf: "local", items: [], wall: "Agents can find these. A person has to show up to finish.", filter: { country: null, metro: null } });
  });

  it("appears in /openapi.json", async () => {
    const spec = await (await SELF.fetch(O + "/openapi.json")).json<{ paths: Record<string, unknown> }>();
    expect(Object.keys(spec.paths)).toContain("/local");
    expect(Object.keys(spec.paths)).toContain("/local.json");
  });

  it("appears in /sitemap.xml alongside the merchant URLs", async () => {
    const xml = await (await SELF.fetch(O + "/sitemap.xml")).text();
    expect(xml).toMatch(/<loc>https:\/\/[a-z.]+\/local<\/loc>/);
    expect(xml).toContain("/merchant/");
  });
});

describe("/llms.txt: agents default to Door A", () => {
  it("describes both shelves and keeps /q and /check the default", async () => {
    const t = await (await SELF.fetch(O + "/llms.txt")).text();
    expect(t).toContain("two shelves");
    expect(t).toContain("Online shops");
    expect(t).toMatch(/https:\/\/[a-z.]+\/local/);
    const shelf = t.split("\n").find((l) => l.includes("/local : the in-person shelf"));
    expect(shelf, "llms.txt documents /local").toBeTruthy();
    expect(shelf!).toContain("person has to show up");
    expect(shelf!).toContain("/local.json");
    // Agents keep the online shelf as the default: /q and /check are still the endpoints it points at.
    const opening = t.slice(0, t.indexOf("## HTTP endpoints"));
    expect(opening).toContain("default for agents");
    expect(opening.indexOf("/q")).toBeLessThan(opening.indexOf("/local"));
  });
});
