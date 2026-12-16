/** GO-KM-AREA: the stall wall's area filter. A country is a closed ISO 3166-1 alpha-2 code, a metro is a closed US
 *  metro slug, and both only HIDE cards: they never reorder them, never score them and never move a card. A card stored
 *  before the area migration has no country and stays on the unfiltered shelf. */
import { describe, expect, it, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nostrEventId } from "../src/nostr-verify";
import { buildFilters, type IngestCtx } from "../src/relay-ingest";
import { COUNTRIES, METROS, areaPick, normalizeCountry, normalizeMetro } from "../src/areas";
import { listStallCards } from "../src/stall";

const O = "https://example.com";
const WALL = "Agents can find these. A person has to show up to finish.";

// Locally generated throwaway keys only; nothing here is published anywhere.
function sign(kind: number, tags: string[][], content: string, sk = secp.utils.randomSecretKey(), created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  const ev = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}

const pkOf = (sk: ReturnType<typeof secp.utils.randomSecretKey>) => bytesToHex(secp.schnorr.getPublicKey(sk));

const FIELDS = { name: "Rosa's tamales", offer: "A dozen tamales, cash or Lightning", place: "Corner of 5th and Main", when: "Tuesdays 8-11am", pay: "rosa@getalby.com", country: "us" };
const card = (sk = secp.utils.randomSecretKey(), over: Record<string, unknown> = {}, d = "tuesdays", created_at?: number) =>
  sign(30420, [["d", d]], JSON.stringify({ ...FIELDS, ...over }), sk, created_at);
const follows = (sk: ReturnType<typeof secp.utils.randomSecretKey>, pubs: string[], created_at = Math.floor(Date.now() / 1000)) => sign(3, pubs.map((p) => ["p", p]), "", sk, created_at);

async function post(path: string, body: unknown) {
  const r = await SELF.fetch(O + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
const json = async (p: string) => (await SELF.fetch(O + p)).json() as Promise<Record<string, unknown>>;
const page = async (p: string) => (await SELF.fetch(O + p, { headers: { accept: "text/html" } })).text();
const code = (b: Record<string, unknown>) => String((b.error as { code?: string } | undefined)?.code ?? "");
const items = async (p = "/local.json") => ((await json(p)).items as Record<string, unknown>[]);

/** Post a card and return its pubkey; the status must be 200 or the fixture is wrong. */
async function stall(over: Record<string, unknown>, sk = secp.utils.randomSecretKey(), d = "stall", created_at?: number) {
  const ev = card(sk, over, d, created_at);
  const r = await post("/local", { event: ev });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { ev, sk, pk: pkOf(sk), d };
}

/** A row stored before migration 0031: a valid signed card whose content has no country key. Inserted as the store
 *  would have left it, because parseStallEvent rightly refuses a new one. */
async function legacyCard(sk: ReturnType<typeof secp.utils.randomSecretKey>, d: string, created_at: number) {
  const { country: _drop, ...noCountry } = FIELDS;
  const ev = sign(30420, [["d", d]], JSON.stringify(noCountry), sk, created_at);
  await env.DB.prepare("INSERT INTO stall_cards (pubkey, d, id, created_at, raw_json) VALUES (?,?,?,?,?)")
    .bind(ev.pubkey, d, ev.id, ev.created_at, JSON.stringify(ev)).run();
  return ev;
}

/** The real D1 binding, except that the first statement whose SQL matches `throwOn` throws (a broken area clause). */
function flakyDb(real: D1Database, throwOn: RegExp, times = 1): D1Database {
  let left = times;
  return new Proxy(real, {
    get(target, prop, recv) {
      if (prop !== "prepare") {
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      }
      return (sql: string) => {
        if (left > 0 && throwOn.test(sql)) {
          left--;
          throw new Error("simulated area-clause failure");
        }
        return target.prepare(sql);
      };
    },
  }) as D1Database;
}

beforeEach(async () => {
  for (const sql of ["DELETE FROM stall_cards", "DELETE FROM stall_follows", "DELETE FROM nostr_events WHERE kind = 30420"]) {
    try { await env.DB.prepare(sql).run(); } catch { /* migration pending */ }
  }
});

describe("the closed lists", () => {
  it("has exactly 249 countries and 40 metros, with the codes the GO names", () => {
    expect(COUNTRIES).toHaveLength(249);
    expect(new Set(COUNTRIES.map(([c]) => c)).size).toBe(249);
    expect(COUNTRIES.find(([c]) => c === "gb")?.[1]).toContain("United Kingdom");
    expect(COUNTRIES.some(([c]) => c === "uk")).toBe(false);
    expect(METROS).toHaveLength(40);
    expect(new Set(METROS.map(([m]) => m)).size).toBe(40);
    expect(METROS.map(([m]) => m)).toContain("kansas-city");
    // Kansas City is ONE shelf: no town, no state suffix.
    expect(METROS.map(([m]) => m)).not.toContain("kansas-city-ks");
    expect(METROS.map(([m]) => m)).not.toContain("kansas-city-mo");
    expect(METROS.map(([m]) => m)).not.toContain("olathe");
  });

  it("normalizes case, and an unknown value is no pick at all", () => {
    expect(normalizeCountry("US")).toBe("us");
    expect(normalizeCountry("gb")).toBe("gb");
    for (const bad of ["uk", "usa", "xx", "zz", "", "u s", 5, null, undefined]) expect(normalizeCountry(bad)).toBeNull();
    expect(normalizeMetro("Kansas-City")).toBe("kansas-city");
    for (const bad of ["olathe", "kansas-city-ks", "", 5, null]) expect(normalizeMetro(bad)).toBeNull();
  });

  it("areaPick: an unknown country is no pick, an unknown metro is no pick, a metro alone means us", () => {
    expect(areaPick(null, null)).toEqual({ country: null, metro: null });
    expect(areaPick("zz", "kansas-city")).toEqual({ country: "us", metro: "kansas-city" });
    expect(areaPick("us", "olathe")).toEqual({ country: "us", metro: null });
    expect(areaPick("ca", "kansas-city")).toEqual({ country: "ca", metro: null });
    expect(areaPick("US", "KANSAS-CITY")).toEqual({ country: "us", metro: "kansas-city" });
  });
});

describe("POST /local: country and metro are validated content keys", () => {
  it("a new card with no country is bad_country; uk, xx, zz and usa are bad_country", async () => {
    const { country: _drop, ...noCountry } = FIELDS;
    const missing = await post("/local", { event: sign(30420, [["d", "x"]], JSON.stringify(noCountry)) });
    expect(missing.status).toBe(400);
    expect(code(missing.body)).toBe("bad_country");
    for (const bad of ["uk", "xx", "zz", "usa", "", "United States", "u\ns", "u<s"]) {
      const r = await post("/local", { event: card(undefined, { country: bad }) });
      expect(r.status, bad).toBe(400);
      expect(code(r.body), bad).toBe("bad_country");
    }
    // A null country is not a country either.
    expect(code((await post("/local", { event: card(undefined, { country: null }) })).body)).toBe("bad_country");
  });

  it("accepts us and gb (either case) and stores the code lowercase", async () => {
    const a = await post("/local", { event: card(undefined, { country: "US" }, "upper-us") });
    expect(a.status).toBe(200);
    const b = await post("/local", { event: card(undefined, { country: "gb" }, "lower-gb") });
    expect(b.status).toBe(200);
    const c = await post("/local", { event: card(undefined, { country: "GB" }, "upper-gb") });
    expect(c.status).toBe(200);
    const list = await items();
    expect(list.map((x) => x.country).sort()).toEqual(["gb", "gb", "us"]);
    expect(list.every((x) => x.metro === null)).toBe(true);
  });

  it("stores metro kansas-city with us, and refuses a metro anywhere else", async () => {
    const ok = await post("/local", { event: card(undefined, { country: "us", metro: "kansas-city" }, "kc") });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((ok.body.card as Record<string, unknown>).metro).toBe("kansas-city");
    // An explicit JSON null (and an omitted key) is "no metro".
    expect((await post("/local", { event: card(undefined, { country: "us", metro: null }, "null-metro") })).status).toBe(200);
    const onCa = await post("/local", { event: card(undefined, { country: "ca", metro: "kansas-city" }, "ca-metro") });
    expect(onCa.status).toBe(400);
    expect(code(onCa.body)).toBe("bad_metro");
    for (const bad of ["olathe", "kansas-city-ks", "kansas-city-mo", "", 5]) {
      const r = await post("/local", { event: card(undefined, { country: "us", metro: bad }, `bad-${String(bad)}`) });
      expect(r.status, String(bad)).toBe(400);
      expect(code(r.body), String(bad)).toBe("bad_metro");
    }
  });

  it("a place line of Kansas City, KS does not make a ca card a kansas-city card", async () => {
    const ev = card(undefined, { country: "ca", place: "Kansas City, KS" }, "ca-kc-place");
    expect((await post("/local", { event: ev })).status).toBe(200);
    const kc = await items("/local.json?metro=kansas-city");
    expect(kc).toHaveLength(0);
    const ca = await items("/local.json?country=ca");
    expect(ca.map((x) => x.country)).toEqual(["ca"]);
    expect(ca[0]!.metro).toBeNull();
  });
});

describe("the filter only hides cards", () => {
  it("no filter returns a card with a country and an older card with a null country", async () => {
    const t = Math.floor(Date.now() / 1000);
    const legacy = await legacyCard(secp.utils.randomSecretKey(), "old-card", t - 300);
    await stall({ country: "us" }, undefined, "new-card", t);
    const list = await items();
    expect(list.map((x) => x.d)).toEqual(["new-card", "old-card"]);
    const old = list.find((x) => x.d === "old-card")!;
    expect(old.id).toBe(legacy.id); // a stored card with no country is not dropped
    expect(old.country).toBeNull();
    expect(old.metro).toBeNull();
    expect((await json("/local.json")).filter).toEqual({ country: null, metro: null });
  });

  it("country=us returns US cards with and without a metro and hides other countries and null-country cards", async () => {
    const t = Math.floor(Date.now() / 1000);
    await legacyCard(secp.utils.randomSecretKey(), "legacy", t - 400);
    await stall({ country: "us", metro: "kansas-city" }, undefined, "us-kc", t - 300);
    await stall({ country: "us" }, undefined, "us-plain", t - 200);
    await stall({ country: "ca" }, undefined, "ca-card", t - 100);
    await stall({ country: "gb" }, undefined, "gb-card", t - 50);

    const us = await items("/local.json?country=us");
    expect(us.map((x) => x.d).sort()).toEqual(["us-kc", "us-plain"]);
    expect(us.find((x) => x.d === "us-kc")!.metro).toBe("kansas-city");
    expect(us.find((x) => x.d === "us-plain")!.metro).toBeNull();

    const ca = await items("/local.json?country=CA");
    expect(ca.map((x) => x.d)).toEqual(["ca-card"]);
    expect((await json("/local.json?country=ca")).filter).toEqual({ country: "ca", metro: null });

    // An unknown country is no country pick at all: the whole shelf, never an error and never an empty wall.
    const unknown = await SELF.fetch(O + "/local.json?country=zz");
    expect(unknown.status).toBe(200);
    const ub = (await unknown.json()) as { items: Record<string, unknown>[]; filter: unknown };
    expect(ub.items).toHaveLength(5);
    expect(ub.filter).toEqual({ country: null, metro: null });
  });

  it("country=us&metro=kansas-city returns only that metro", async () => {
    const t = Math.floor(Date.now() / 1000);
    await stall({ country: "us", metro: "kansas-city" }, undefined, "kc", t - 100);
    await stall({ country: "us", metro: "new-york" }, undefined, "nyc", t - 50);
    await stall({ country: "us" }, undefined, "no-metro", t);
    const kc = await items("/local.json?country=us&metro=kansas-city");
    expect(kc.map((x) => x.d)).toEqual(["kc"]);
    expect((await json("/local.json?country=us&metro=kansas-city")).filter).toEqual({ country: "us", metro: "kansas-city" });
  });

  it("country=ca&metro=kansas-city ignores the metro and returns CA cards", async () => {
    const t = Math.floor(Date.now() / 1000);
    await stall({ country: "ca" }, undefined, "ca", t - 100);
    await stall({ country: "us", metro: "kansas-city" }, undefined, "kc", t - 50);
    const list = await items("/local.json?country=ca&metro=kansas-city");
    expect(list.map((x) => x.d)).toEqual(["ca"]);
    expect((await json("/local.json?country=ca&metro=kansas-city")).filter).toEqual({ country: "ca", metro: null });
  });

  it("metro=kansas-city with no country is that US metro", async () => {
    const t = Math.floor(Date.now() / 1000);
    await stall({ country: "us", metro: "kansas-city" }, undefined, "kc", t - 100);
    await stall({ country: "us", metro: "new-york" }, undefined, "nyc", t - 50);
    await stall({ country: "ca" }, undefined, "ca", t);
    const list = await items("/local.json?metro=kansas-city");
    expect(list.map((x) => x.d)).toEqual(["kc"]);
    expect((await json("/local.json?metro=kansas-city")).filter).toEqual({ country: "us", metro: "kansas-city" });
  });

  it("inside a metro, a followed author stays ahead and a followed author in another metro is hidden", async () => {
    const t = Math.floor(Date.now() / 1000);
    const followedSk = secp.utils.randomSecretKey();
    const strangerSk = secp.utils.randomSecretKey();
    const elsewhereSk = secp.utils.randomSecretKey();
    const followed = await stall({ country: "us", metro: "kansas-city" }, followedSk, "followed-kc", t - 300);
    const stranger = await stall({ country: "us", metro: "kansas-city" }, strangerSk, "stranger-kc", t);
    const elsewhere = await stall({ country: "us", metro: "new-york" }, elsewhereSk, "followed-nyc", t - 60);
    const viewer = secp.utils.randomSecretKey();
    expect((await post("/local/follows", { event: follows(viewer, [followed.pk, elsewhere.pk]) })).status).toBe(200);
    const viewerPk = pkOf(viewer);

    const inKc = await items(`/local.json?viewer=${viewerPk}&country=us&metro=kansas-city`);
    expect(inKc.map((x) => x.pubkey)).toEqual([followed.pk, stranger.pk]);
    expect(inKc.some((x) => x.pubkey === elsewhere.pk)).toBe(false);
    // The unfiltered shelf still puts both followed authors first (newest first inside that band), then the stranger.
    const all = await items(`/local.json?viewer=${viewerPk}`);
    expect(all.map((x) => x.pubkey)).toEqual([elsewhere.pk, followed.pk, stranger.pk]);
    // A viewer alone still makes the page private; an area pick alone does not.
    expect((await SELF.fetch(`${O}/local.json?viewer=${viewerPk}&country=us`)).headers.get("Cache-Control")).toBe("private, no-store");
    expect((await SELF.fetch(`${O}/local.json?country=us&metro=kansas-city`)).headers.get("Cache-Control")).toContain("public");
  });

  it("the item has country and metro and no score, rank, tip, paid or host key", async () => {
    await stall({ country: "us", metro: "kansas-city" }, undefined, "kc");
    const item = (await items())[0]!;
    expect(item.country).toBe("us");
    expect(item.metro).toBe("kansas-city");
    expect(Object.keys(item)).toEqual(["id", "pubkey", "d", "name", "offer", "place", "when", "pay", "link", "created_at", "offers", "country", "metro"]);
    for (const k of ["score", "rank", "tip", "paid", "host"]) expect(k in item, k).toBe(false);
  });

  it("an empty filtered shelf says so, and an empty unfiltered shelf keeps its own sentence", async () => {
    const empty = await page("/local?country=gb");
    expect(empty).toContain("No stalls in this area.");
    expect(empty).not.toContain("No stalls listed yet.");
    const plain = await page("/local");
    expect(plain).toContain("No stalls listed yet.");
    expect(plain).not.toContain("No stalls in this area.");
  });

  it("a thrown area clause falls back to the unfiltered read, not to an empty wall", async () => {
    const t = Math.floor(Date.now() / 1000);
    await stall({ country: "us" }, undefined, "us", t - 100);
    await stall({ country: "ca" }, undefined, "ca", t - 50);
    const broken = flakyDb(env.DB, /country = \?/);
    const list = await listStallCards(broken, null, { country: "us", metro: null });
    expect(list.items.map((x) => x.d).sort()).toEqual(["ca", "us"]);
  });
});

describe("the page and the copy", () => {
  it("/local has the area filter, the signed stall script and no signer field", async () => {
    const h = await page("/local");
    expect(h).toContain('data-testid="area-filter"');
    expect(h).toContain("Show this area");
    expect(h).toContain("All areas");
    expect(h).toContain('name="country"');
    expect(h).toContain('name="metro"');
    expect(h).toContain("Kansas City</option>");
    expect(h).toMatch(/<option value="us">United States of America<\/option>/);
    expect(h).toMatch(/src="\/km-stall\.js" integrity="sha384-[A-Za-z0-9+/=]+"/);
    expect(h).not.toContain("signEvent");
    expect(h).not.toMatch(/name="nsec"/i);
    expect(h).toContain(WALL);
  });

  it("keeps the viewer on the filter form and on the All areas link", async () => {
    const viewer = pkOf(secp.utils.randomSecretKey());
    const h = await page(`/local?viewer=${viewer}&country=us&metro=kansas-city`);
    expect(h).toContain(`<input type="hidden" name="viewer" value="${viewer}">`);
    expect(h).toContain(`<a href="/local?viewer=${viewer}">All areas</a>`);
    expect(h).toMatch(/<option value="kansas-city" selected>Kansas City<\/option>/);
    expect(h).toMatch(/<option value="us" selected>United States of America<\/option>/);
  });

  it("the post form asks for a country and an optional US metro", async () => {
    const h = await page("/local");
    expect(h).toContain('name="country" required');
    expect(h).toContain("optional metro");
    expect(h).not.toContain("Six fields, signed");
  });

  it("the wall sentence is unchanged and llms.txt still names /q before /local and says there is no score", async () => {
    const t = await (await SELF.fetch(`${O}/llms.txt`)).text();
    const full = await (await SELF.fetch(`${O}/llms-full.txt`)).text();
    const shelf = full.split("\n").find((l) => l.includes("/local : the in-person shelf"));
    expect(shelf, "llms.txt documents /local").toBeTruthy();
    expect(shelf!).toContain("country");
    expect(shelf!).toContain("metro");
    expect(shelf!).toContain("kansas-city");
    expect(shelf!).toContain("does not reorder");
    expect(shelf!).toContain("there is no score");
    expect(shelf!).toContain("not the agent default");
    expect(shelf!).toContain("a person has to show up to finish");
    expect(shelf!).toContain("/q and /check");
    const opening = t.slice(0, t.indexOf("## HTTP endpoints"));
    expect(opening).toContain("default for agents");
    expect(opening.indexOf("/q")).toBeLessThan(opening.indexOf("/local"));
    expect(WALL).toBe("Agents can find these. A person has to show up to finish.");
  });

  it("buildFilters requests 30420 and 30421 together", () => {
    const f = buildFilters({ domains: new Set(["store.example"]) } as IngestCtx, 0);
    expect(f).toContainEqual({ kinds: [30420, 30421], since: 0 });
    for (const filt of f) {
      const kinds = (filt as { kinds?: number[] }).kinds;
      if (kinds && kinds !== f.find((x) => (x as { kinds?: number[] }).kinds?.includes(30420))?.kinds) {
        expect(kinds).not.toContain(30420);
        expect(kinds).not.toContain(30421);
      }
    }
  });
});
