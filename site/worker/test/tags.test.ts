/** GO-KM-TAGS: one category from the closed shelf list and the optional tags on a person-posted kind 30421 offer, and
 *  the /local/items pile. A category and a tag are cheap to claim, so they are not trust, not a score and not a rank:
 *  they only hide rows, the order stays follows then newest, and price is not a sort key. Only a signed event is
 *  accepted, and every fixture here is signed with a locally generated throwaway key: nothing is published. */
import { describe, expect, it, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nostrEventId } from "../src/nostr-verify";
import { buildFilters, ingestEvents, validateRelayEvent, type IngestCtx } from "../src/relay-ingest";
import { CATEGORIES, normalizeCategory, splitTags } from "../src/categories";
import { listLocalItems } from "../src/items";
import { OFFER_LIMITS } from "../src/offer";

const O = "https://example.com";
// GO-KM-AREA: a new kind 30420 must carry a country, so every stall fixture here signs one.
const STALL_FIELDS = { name: "Rosa's tamales", offer: "A dozen tamales, cash or Lightning", place: "Corner of 5th and Main", when: "Tuesdays 8-11am", pay: "rosa@getalby.com", country: "us" };
// GO-KM-TAGS: a new kind 30421 must carry one category from the closed list.
const OFFER_FIELDS = { name: "A dozen tamales", price: "$18 or 20k sats", category: "toys-games" };

function sign(kind: number, tags: string[][], content: string, sk = secp.utils.randomSecretKey(), created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  const ev = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}

const pkOf = (sk: ReturnType<typeof secp.utils.randomSecretKey>) => bytesToHex(secp.schnorr.getPublicKey(sk));
const card = (sk = secp.utils.randomSecretKey(), over: Record<string, unknown> = {}, d = "tuesdays", created_at?: number) =>
  sign(30420, [["d", d]], JSON.stringify({ ...STALL_FIELDS, ...over }), sk, created_at);

/** One signed offer. `over` changes a content key, `drop` omits one, and `extraTags` adds a tag (an `a`/`d` tag is
 *  fixed here: the author is always the signer and the stall is their own). */
const offer = (
  sk: ReturnType<typeof secp.utils.randomSecretKey>,
  stallD: string,
  itemD: string,
  over: Record<string, unknown> = {},
  created_at?: number,
  extraTags: string[][] = [],
  drop: string[] = [],
) => {
  const content: Record<string, unknown> = { ...OFFER_FIELDS, ...over };
  for (const k of drop) delete content[k];
  return sign(30421, [["d", itemD], ["a", `30420:${pkOf(sk)}:${stallD}`, "wss://relay.example"], ...extraTags], JSON.stringify(content), sk, created_at);
};

async function post(path: string, body: unknown) {
  const r = await SELF.fetch(O + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
const json = async (p: string) => (await SELF.fetch(O + p)).json() as Promise<Record<string, unknown>>;
const page = async (p: string) => (await SELF.fetch(O + p, { headers: { accept: "text/html" } })).text();
const code = (b: Record<string, unknown>) => String((b.error as { code?: string } | undefined)?.code ?? "");
const items = async (p = "/local/items.json") => ((await json(p)).items as Record<string, unknown>[]);
const filterOf = async (p: string) => (await json(p)).filter as Record<string, unknown>;

/** Post a stall card and return the signer's secret key plus the pubkey. */
async function stall(sk = secp.utils.randomSecretKey(), d = "tuesdays", over: Record<string, unknown> = {}, created_at?: number) {
  const r = await post("/local", { event: card(sk, over, d, created_at) });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { sk, pk: pkOf(sk), d };
}

/** A post a valid offer and return the offer item the store replies with. */
async function offerPost(sk: ReturnType<typeof secp.utils.randomSecretKey>, stallD: string, itemD: string, over: Record<string, unknown> = {}, created_at?: number) {
  const ev = offer(sk, stallD, itemD, over, created_at);
  const r = await post("/local/offer", { event: ev });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.offer as Record<string, unknown>;
}

beforeEach(async () => {
  for (const sql of ["DELETE FROM stall_offers", "DELETE FROM stall_cards", "DELETE FROM stall_follows", "DELETE FROM nostr_events WHERE kind IN (30420, 30421, 3)"]) {
    try { await env.DB.prepare(sql).run(); } catch { /* migration pending */ }
  }
});

describe("the closed category list", () => {
  it("is the Craigslist for-sale slugs, then the services slugs, then other", () => {
    expect(CATEGORIES.map(([slug]) => slug)).toEqual([
      "antiques", "appliances", "arts-crafts", "atv-utv-sno", "auto-parts",
      "aviation", "baby-kid", "barter", "beauty-hlth", "bike-parts",
      "bikes", "boat-parts", "boats", "books", "business",
      "cars-trucks", "cds-dvd-vhs", "cell-phones", "clothes-acc", "collectibles",
      "computer-parts", "computers", "electronics", "farm-garden", "free",
      "furniture", "garage-sale", "general", "heavy-equip", "household",
      "jewelry", "materials", "motorcycle-parts", "motorcycles", "music-instr",
      "photo-video", "rvs-camp", "sporting", "tickets", "tools",
      "toys-games", "trailers", "video-gaming", "wanted", "wheels-tires",
      "automotive", "beauty", "cell-mobile", "computer", "creative",
      "cycle", "event", "financial", "health-well", "labor-move",
      "legal", "lessons", "marine", "pet", "real-estate",
      "skilled-trade", "sm-biz-ads", "travel-vac", "write-ed-tran", "other"
    ]);
    // `A-Z` or `a-z` on the list, stored lowercase; nothing is trimmed.
    expect(normalizeCategory("TOYS-GAMES")).toBe("toys-games");
    expect(normalizeCategory(" toys")).toBeNull();
    expect(normalizeCategory("toys ")).toBeNull();
    expect(normalizeCategory("toy")).toBeNull();
    expect(normalizeCategory("records")).toBeNull();
    expect(normalizeCategory("Other")).toBe("other");
    expect(normalizeCategory("")).toBeNull();
    expect(normalizeCategory(null)).toBeNull();
    expect(normalizeCategory(5)).toBeNull();
  });

  it("splits tags on every run that is not an ASCII letter or digit, keeps 2-32, drops a duplicate and never truncates", () => {
    expect(splitTags("near-mint")).toEqual(["near", "mint"]);
    expect(splitTags("t-shirt")).toEqual(["shirt"]);
    expect(splitTags("a")).toEqual([]);
    expect(splitTags("Near-Mint near-mint")).toEqual(["near", "mint"]);
    expect(splitTags("ab")).toEqual(["ab"]);
    expect(splitTags("a".repeat(32))).toEqual(["a".repeat(32)]);
    expect(splitTags("a".repeat(33))).toEqual([]);
    expect(splitTags("THIS-TOKEN-IS-WAY-OVER-THE-THIRTY-TWO-CHAR-LIMIT")).toEqual(["this", "token", "is", "way", "over", "the", "thirty", "two", "char", "limit"]);
  });
});

describe("POST /local/offer: one required category, optional tags", () => {
  it("rejects a missing, null, empty, toy or records category as bad_category; toys-games and general are accepted and stored lowercase", async () => {
    const { sk, d } = await stall();
    for (const bad of [offer(sk, d, "no-key", {}, undefined, [], ["category"]), offer(sk, d, "null-key", { category: null }), offer(sk, d, "empty", { category: "" }), offer(sk, d, "toy", { category: "toy" }), offer(sk, d, "records", { category: "records" }), offer(sk, d, "trimmed", { category: " toys" }), offer(sk, d, "number", { category: 5 })]) {
      const r = await post("/local/offer", { event: bad });
      expect(r.status, bad.id).toBe(400);
      expect(code(r.body), bad.id).toBe("bad_category");
    }
    const t = Math.floor(Date.now() / 1000);
    const toys = await offerPost(sk, d, "toys-item", { category: "TOYS-GAMES" }, t - 60);
    expect(toys.category).toBe("toys-games");
    const general = await offerPost(sk, d, "other-item", { category: "General" }, t);
    expect(general.category).toBe("general");
    const leftover = await offerPost(sk, d, "leftover", { category: "Other" }, t - 120);
    expect(leftover.category).toBe("other");
    const list = await items();
    expect(list.map((i) => i.category)).toEqual(["general", "toys-games", "other"]);
    expect((await filterOf("/local/items.json?category=toys-games")).categoryMiss).toBe(false);
  });

  it("tags [Near-Mint, a, transformer, near-mint, over-32] store [near, mint, transformer] and the offer still posts", async () => {
    const { sk, d } = await stall();
    const posted = await offerPost(sk, d, "tamales", { tags: ["Near-Mint", "a", "transformer", "near-mint", "THIS-TOKEN-IS-WAY-OVER-THE-THIRTY-TWO-CHAR-LIMIT"] });
    expect(posted.tags).toEqual(["near", "mint", "transformer"]);
    const row = await env.DB.prepare("SELECT tags FROM stall_offers WHERE id = ?").bind(posted.id).first<{ tags: string | null }>();
    expect(JSON.parse(String(row?.tags))).toEqual(["near", "mint", "transformer"]);
    expect((await items())[0]!.tags).toEqual(["near", "mint", "transformer"]);
  });

  it("tags 5 or {} is bad_tags; omit, null, \"\" and [] store no tags", async () => {
    const { sk, d } = await stall();
    for (const bad of [{ tags: 5 }, { tags: {} }]) {
      const r = await post("/local/offer", { event: offer(sk, d, "bad-tags", bad) });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(code(r.body), JSON.stringify(bad)).toBe("bad_tags");
    }
    for (const none of [offer(sk, d, "omit", {}, undefined, [], ["tags"]), offer(sk, d, "null", { tags: null }), offer(sk, d, "empty", { tags: "" }), offer(sk, d, "array", { tags: [] })]) {
      const r = await post("/local/offer", { event: none });
      expect(r.status, none.id).toBe(200);
      expect((r.body.offer as Record<string, unknown>).tags).toEqual([]);
      const row = await env.DB.prepare("SELECT tags FROM stall_offers WHERE id = ?").bind(none.id).first<{ tags: string | null }>();
      expect(row?.tags).toBeNull();
    }
  });

  it("keeps the 20-slug cap and accepts an offer whose tags were all dropped", async () => {
    const { sk, d } = await stall();
    const dropped = await offerPost(sk, d, "all-dropped", { tags: ["a", "!", "a".repeat(33)] });
    expect(dropped.tags).toEqual([]);
    for (let i = 1; i < OFFER_LIMITS.perStall; i++) await offerPost(sk, d, `slug-${i}`, { price: `${i}` });
    expect(code((await post("/local/offer", { event: offer(sk, d, "over", {}) })).body)).toBe("offer_cap");
  });
});

describe("GET /local/items: the pile", () => {
  it("an offer stored with no category still appears with no category param, and is hidden for category=toys-games", async () => {
    const { sk, pk, d } = await stall();
    const t = Math.floor(Date.now() / 1000);
    // An offer stored before this change: the signed content has no category key, the columns stay null.
    const old = sign(30421, [["d", "old-item"], ["a", `30420:${pk}:${d}`, "wss://relay.example"]], JSON.stringify({ name: "Old table", price: "free" }), sk, t - 60);
    await env.DB.prepare("INSERT INTO stall_offers (pubkey, d, stall_d, id, created_at, raw_json) VALUES (?,?,?,?,?,?)")
      .bind(pk, "old-item", d, old.id, old.created_at, JSON.stringify(old)).run();
    await offerPost(sk, d, "new-item", { name: "New lamp" }, t);
    const all = await items();
    expect(all.map((i) => i.name)).toEqual(["New lamp", "Old table"]);
    expect(all[1]!.category).toBeNull();
    expect(all[1]!.tags).toEqual([]);
    const filtered = await items("/local/items.json?category=toys-games");
    expect(filtered.map((i) => i.name)).toEqual(["New lamp"]);
    const h = await page("/local/items?category=books");
    expect(h).toContain("No items in this pile.");
  });

  it("category and every tag are ANDed: only the offer with that category and both tags returns", async () => {
    const { sk, d } = await stall();
    await offerPost(sk, d, "both", { category: "toys-games", tags: ["transformer", "mint"] });
    await offerPost(sk, d, "one-tag", { category: "toys-games", tags: ["transformer"] });
    await offerPost(sk, d, "other-category", { category: "books", tags: ["transformer", "mint"] });
    const r = await items("/local/items.json?category=toys-games&tag=transformer&tag=mint");
    expect(r.map((i) => i.d)).toEqual(["both"]);
    // Duplicates in the query are dropped.
    expect((await items("/local/items.json?category=toys-games&tag=transformer&tag=transformer&tag=mint")).map((i) => i.d)).toEqual(["both"]);
  });

  it("category=toyz is 200 with items: [], filter.category null and categoryMiss true, and does not return the other offers", async () => {
    const { sk, d } = await stall();
    await offerPost(sk, d, "lamp", { category: "toys-games" });
    await offerPost(sk, d, "book", { category: "books" });
    const res = await SELF.fetch(`${O}/local/items.json?category=toyz`);
    expect(res.status).toBe(200);
    const b = (await res.json()) as Record<string, unknown>;
    expect(b.items).toEqual([]);
    const f = b.filter as Record<string, unknown>;
    expect(f.category).toBeNull();
    expect(f.categoryMiss).toBe(true);
    // An absent category is no clause, not a miss.
    expect((await filterOf("/local/items.json")).categoryMiss).toBe(false);
    expect((await filterOf("/local/items.json?category=toys-games")).categoryMiss).toBe(false);
    const h = await page("/local/items?category=toyz");
    expect(h).toContain("No items in this pile.");
    expect(h).not.toContain("No items listed yet.");
  });

  it("area is the parent stall card: country=us&metro=kansas-city keeps only that metro and leaves a Chicago stall off", async () => {
    const kc = await stall(undefined, "kc-card", { metro: "kansas-city" });
    const chi = await stall(undefined, "chi-card", { metro: "chicago" });
    await offerPost(kc.sk, kc.d, "kc-toys");
    await offerPost(chi.sk, chi.d, "chi-toys");
    const list = await items("/local/items.json?country=us&metro=kansas-city");
    expect(list.map((i) => i.d)).toEqual(["kc-toys"]);
    expect((list[0]!.stall as Record<string, unknown>).metro).toBe("kansas-city");
    const f = await filterOf("/local/items.json?country=us&metro=kansas-city");
    expect(f).toMatchObject({ country: "us", metro: "kansas-city" });
    // An unknown country is no country pick: the other clauses still apply and the pile is not empty.
    expect((await items("/local/items.json?country=zz&category=toys-games")).length).toBe(2);
    // An unknown metro is no metro pick.
    expect((await items("/local/items.json?country=us&metro=olathe")).length).toBe(2);
  });

  it("metro with no country means us+kansas-city; country=ca ignores the metro", async () => {
    const kc = await stall(undefined, "kc-card-2", { metro: "kansas-city" });
    const ca = await stall(undefined, "ca-card", { country: "ca" });
    await offerPost(kc.sk, kc.d, "kc-item");
    await offerPost(ca.sk, ca.d, "ca-item");
    expect((await items("/local/items.json?metro=kansas-city")).map((i) => i.d)).toEqual(["kc-item"]);
    expect((await filterOf("/local/items.json?metro=kansas-city")).country).toBe("us");
    expect((await items("/local/items.json?country=ca&metro=kansas-city")).map((i) => i.d)).toEqual(["ca-item"]);
    expect((await filterOf("/local/items.json?country=ca&metro=kansas-city")).metro).toBeNull();
  });

  it("inside a category a followed author is still ahead of a newer stranger, and a followed author in another category is hidden", async () => {
    const t = Math.floor(Date.now() / 1000);
    const followedToys = await stall(undefined, "followed-toys", {}, t - 300);
    const followedBooks = await stall(undefined, "followed-books", {}, t - 290);
    const stranger = await stall(undefined, "stranger", {}, t - 280);
    await offerPost(followedToys.sk, followedToys.d, "followed-toy", { category: "toys-games" }, t - 200);
    await offerPost(followedBooks.sk, followedBooks.d, "followed-book", { category: "books" }, t - 100); // newer than the toy
    await offerPost(stranger.sk, stranger.d, "stranger-toy", { category: "toys-games" }, t); // newest of all
    const viewer = secp.utils.randomSecretKey();
    const follows = sign(3, [["p", followedToys.pk], ["p", followedBooks.pk]], "", viewer, t);
    expect((await post("/local/follows", { event: follows })).status).toBe(200);
    const v = encodeURIComponent(pkOf(viewer));
    // The followed toy is ahead of a newer stranger toy; the followed author in another category is hidden.
    const list = await items(`/local/items.json?category=toys-games&viewer=${v}`);
    expect(list.map((i) => i.d)).toEqual(["followed-toy", "stranger-toy"]);
    // With no category the order is follows first, then newest, and no category reorders it.
    const all = await items(`/local/items.json?viewer=${v}`);
    expect(all.map((i) => i.d)).toEqual(["followed-book", "followed-toy", "stranger-toy"]);
    // A `viewer` stays on the page form; there is no offer form on the pile, only the filter.
    const h = await page(`/local/items?viewer=${v}`);
    expect(h).toContain(`name="viewer" value="${v}"`);
  });

  it("an item has category, tags and stall, and no score, rank, tip, paid or host key", async () => {
    const { sk, d } = await stall(undefined, "field-card", { metro: "kansas-city" });
    await offerPost(sk, d, "field-item", { tags: ["lamp"], note: "one line", link: "https://example.org/lamp" });
    const item = (await items())[0]!;
    expect(Object.keys(item).sort()).toEqual(["category", "created_at", "d", "id", "link", "name", "note", "price", "pubkey", "stall", "stall_d", "tags"]);
    expect(Object.keys(item.stall as Record<string, unknown>).sort()).toEqual(["country", "d", "link", "metro", "name", "offer", "pay", "place", "when"]);
    expect(item.category).toBe("toys-games");
    expect(item.tags).toEqual(["lamp"]);
    const nested = ((await json("/local.json")).items as Record<string, unknown>[])[0]!.offers as Record<string, unknown>[];
    expect(nested).toHaveLength(1);
    for (const k of ["score", "rank", "tip", "paid", "host"]) {
      expect(k in item, k).toBe(false);
      expect(k in (item.stall as Record<string, unknown>), k).toBe(false);
      expect(k in nested[0]!, k).toBe(false);
    }
    // The offer object on a /local.json card gains category and tags at the end.
    expect(Object.keys(nested[0]!).slice(-2)).toEqual(["category", "tags"]);
  });

  it("a thrown category query is retried once without the clause: the pile is not emptier and not just the match", async () => {
    const { sk, d } = await stall();
    await offerPost(sk, d, "match", { category: "toys-games" });
    await offerPost(sk, d, "other", { category: "books" });
    let thrown = false;
    const db = {
      prepare: (sql: string) => {
        const st = env.DB.prepare(sql);
        return {
          bind: (...args: unknown[]) => {
            const b = st.bind(...args);
            return {
              all: async () => {
                if (!thrown && sql.includes("o.category")) {
                  thrown = true;
                  throw new Error("the category clause failed");
                }
                return b.all();
              },
              first: () => b.first(),
              run: () => b.run(),
            };
          },
        };
      },
    } as unknown as D1Database;
    const r = await listLocalItems(db, null, { category: "toys-games", tags: [], country: null, metro: null, categoryMiss: false });
    expect(thrown).toBe(true);
    // The retry without the clause returns both offers: a failed clause never becomes the only (or an empty) result.
    expect(r.items.map((i) => i.d).sort()).toEqual(["match", "other"]);
  });
});

describe("/local and /local/items pages", () => {
  it("keeps the wall sentence, links Items from /local, and the offer form carries category and tags", async () => {
    const { sk, d } = await stall();
    await offerPost(sk, d, "shown-item", { category: "toys-games", tags: ["lamp"] });
    const h = await page("/local");
    expect(h).toContain("Agents can find these. A person has to show up to finish.");
    expect(h).toContain('data-testid="items-link"');
    expect(h).toContain('href="/local/items"');
    expect(h).toContain('name="category"');
    expect(h).toContain('name="tags"');
    expect(h).toContain("<option value=\"toys-games\">toys+games</option>");
    // On /local an offer shows its category label and its tags.
    expect(h).toContain('data-testid="offer-category"');
    expect(h).toContain('data-testid="offer-tags"');
    expect(h).toContain("toys+games");
    expect(h).toContain("lamp");
  });

  it("the items page has the filter, the for-sale labels, the services labels, then other, and a no-script area form", async () => {
    const h = await page("/local/items");
    expect(h).toContain('data-testid="item-filter"');
    expect(h).toContain('method="get"');
    expect(h).toContain('name="category"');
    expect(h).toContain('name="tag"');
    expect(h).toContain('name="country"');
    expect(h).toContain('name="metro"');
    expect(h).toContain("Show these items");
    expect(h).toContain("All items");
    expect(h).toContain("Agents can find these. A person has to show up to finish.");
    expect(h).toContain("No items listed yet.");
    const labels = CATEGORIES.map(([, label]) => label);
    expect(h.indexOf(">antiques<")).toBeGreaterThan(-1);
    expect(h.indexOf(">antiques<")).toBeLessThan(h.indexOf(">toys+games<"));
    expect(h.indexOf(">toys+games<")).toBeLessThan(h.indexOf(">write/ed/tran<"));
    expect(h.indexOf(">write/ed/tran<")).toBeLessThan(h.indexOf(">other<"));
    for (const label of labels) expect(h, label).toContain(`>${label}<`);
    // No script is required for the filter.
    expect(h).not.toContain('data-testid="offer-form"');
  });

  it("marks the applied options and keeps the viewer on the form and on the All items link", async () => {
    const { sk, d } = await stall(undefined, "mark-card", { metro: "kansas-city" });
    await offerPost(sk, d, "marked", { category: "toys-games", tags: ["lamp"], name: "Marked lamp" });
    const v = pkOf(secp.utils.randomSecretKey());
    const h = await page(`/local/items?category=toys-games&tag=lamp&country=us&metro=kansas-city&viewer=${v}`);
    expect(h).toContain('<option value="toys-games" selected>');
    expect(h).toContain('<option value="us" selected>');
    expect(h).toContain('<option value="kansas-city" selected>');
    expect(h).toContain(`name="viewer" value="${v}"`);
    expect(h).toContain(`/local/items?viewer=${v}`);
    expect(h).toContain('value="lamp"');
    expect(h).toContain("Marked lamp");
  });

  it("escapes the offer name and price on the items page", async () => {
    const { sk, d } = await stall();
    await offerPost(sk, d, "escaped", { name: "Tom & Jerry's \"deal\"", price: "18 & up", tags: ["a&bb"] });
    const h = await page("/local/items");
    expect(h).toContain("Tom &amp; Jerry's &quot;deal&quot;");
    expect(h).toContain("18 &amp; up");
    // `a&bb` is split into `a` and `bb`; `a` is dropped, so only `bb` is shown (escaped like everything else).
    expect(h).toContain('data-testid="item-tags"');
    expect(h).toContain(">bb<");
    expect(h).not.toContain('<a href="javascript');
  });

  it("loads /km-offer.js with an integrity hash on /local and never asks for an nsec or contains signEvent", async () => {
    const local = await page("/local");
    expect(local).toContain('src="/km-offer.js" integrity="sha384-');
    expect(local).toContain('crossorigin="anonymous"');
    for (const h of [local, await page("/local/items")]) {
      expect(h).not.toContain("signEvent");
      expect(h).not.toMatch(/name="nsec"/i);
    }
  });
});

describe("relay, filters and /offers stay put", () => {
  it("buildFilters still requests neither 30420 nor 30421", () => {
    for (const filt of buildFilters({ domains: new Set(["store.example"]) } as IngestCtx, 0)) {
      const kinds = (filt as { kinds?: number[] }).kinds;
      if (kinds) {
        expect(kinds).not.toContain(30420);
        expect(kinds).not.toContain(30421);
      }
    }
  });

  it("stores a 30421 with its category and tags through the same parser and returns d: null", async () => {
    const ctx = { domains: new Set() } as IngestCtx;
    const sk = secp.utils.randomSecretKey();
    const stallEv = card(sk, {}, "relay-stall");
    const offerEv = offer(sk, "relay-stall", "relay-tamales", { tags: ["Near-Mint"] });
    const r = await ingestEvents(env.DB, [{ ev: stallEv as never, relay: "wss://relay.one.test" }, { ev: offerEv as never, relay: "wss://relay.one.test" }], ctx);
    expect(r.accepted).toBe(2);
    const row = await env.DB.prepare("SELECT category, tags FROM stall_offers WHERE id = ?").bind(offerEv.id).first<{ category: string | null; tags: string | null }>();
    expect(row?.category).toBe("toys-games");
    expect(JSON.parse(String(row?.tags))).toEqual(["near", "mint"]);
    // A 30421 without a category fails the parser and is not stored.
    const bad = offer(sk, "relay-stall", "bad", {}, undefined, [], ["category"]);
    expect(validateRelayEvent(bad, ctx).ok).toBe(false);
  });

  it("GET /offers is still the crawled product catalog", async () => {
    const { sk, d } = await stall();
    await offerPost(sk, d, "not-in-offers", { name: "Zzqx stall offer only" });
    const r = await SELF.fetch(`${O}/offers?q=tamales`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { items?: { name?: string }[] };
    expect((body.items ?? []).some((i) => (i.name ?? "").includes("Zzqx stall offer only"))).toBe(false);
  });

  it("llms.txt names /q before /local, says there is no score, and names /local/items with its params", async () => {
    const t = await (await SELF.fetch(`${O}/llms.txt`)).text();
    const opening = t.slice(t.indexOf("This map has two shelves."), t.indexOf("\n", t.indexOf("This map has two shelves.")));
    expect(opening.indexOf("/q")).toBeGreaterThan(-1);
    expect(opening.indexOf("/q")).toBeLessThan(opening.indexOf("/local"));
    expect(t).toContain("there is no score");
    const line = t.split("\n").find((l) => l.includes("/local/items") && l.includes("category"));
    expect(line, "llms.txt documents the /local/items query").toBeTruthy();
    expect(line!).toContain("tag=");
    expect(line!).toContain("country");
    expect(line!).toContain("metro");
    expect(line!).toMatch(/hides rows|does not reorder/);
  });
});
