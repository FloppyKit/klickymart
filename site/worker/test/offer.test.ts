/** GO-KM-OFFER: a person-posted offer (kind 30421) on that person's own stored stall card.
 *  Only a signed event is accepted; the four fields are never an unsigned form post. Price is text and is never a sort
 *  key; an offer does not move a card, is not a score, and the relay stores one only when the stall is known. */
import { describe, expect, it, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nostrEventId } from "../src/nostr-verify";
import { buildFilters, ingestEvents, validateRelayEvent, type IngestCtx } from "../src/relay-ingest";
import { OFFER_LIMITS } from "../src/offer";

const O = "https://example.com";
// GO-KM-AREA: a new kind 30420 must carry a country, so every stall fixture here signs one.
const STALL_FIELDS = { name: "Rosa's tamales", offer: "A dozen tamales, cash or Lightning", place: "Corner of 5th and Main", when: "Tuesdays 8-11am", pay: "rosa@getalby.com", country: "us" };

// Locally generated throwaway keys only; nothing here is published anywhere.
function sign(kind: number, tags: string[][], content: string, sk = secp.utils.randomSecretKey(), created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  const ev = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}

const pkOf = (sk: ReturnType<typeof secp.utils.randomSecretKey>) => bytesToHex(secp.schnorr.getPublicKey(sk));
const card = (sk = secp.utils.randomSecretKey(), over: Record<string, unknown> = {}, d = "tuesdays", created_at?: number) =>
  sign(30420, [["d", d]], JSON.stringify({ ...STALL_FIELDS, ...over }), sk, created_at);

// GO-KM-TAGS: a new kind 30421 must carry one category from the closed list, so every offer fixture here signs one.
const OFFER_FIELDS = { name: "A dozen tamales", price: "$18 or 20k sats", category: "toys-games" };
const offer = (sk: ReturnType<typeof secp.utils.randomSecretKey>, stallD: string, itemD: string, over: Record<string, unknown> = {}, created_at?: number, extraTags: string[][] = []) =>
  sign(30421, [["d", itemD], ["a", `30420:${pkOf(sk)}:${stallD}`, "wss://relay.example"], ...extraTags], JSON.stringify({ ...OFFER_FIELDS, ...over }), sk, created_at);

async function post(path: string, body: unknown) {
  const r = await SELF.fetch(O + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
const json = async (p: string) => (await SELF.fetch(O + p)).json() as Promise<Record<string, unknown>>;
const page = async (p: string) => (await SELF.fetch(O + p, { headers: { accept: "text/html" } })).text();
const code = (b: Record<string, unknown>) => String((b.error as { code?: string } | undefined)?.code ?? "");
const items = async (p = "/local.json") => ((await json(p)).items as Record<string, unknown>[]);

/** Post a stall card and return the signer's secret key plus the pubkey. */
async function stall(sk = secp.utils.randomSecretKey(), d = "tuesdays", created_at?: number) {
  const r = await post("/local", { event: card(sk, {}, d, created_at) });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { sk, pk: pkOf(sk), d };
}

beforeEach(async () => {
  for (const sql of ["DELETE FROM stall_offers", "DELETE FROM stall_cards", "DELETE FROM stall_follows", "DELETE FROM nostr_events WHERE kind IN (30420, 30421)"]) {
    try { await env.DB.prepare(sql).run(); } catch { /* migration pending */ }
  }
});

describe("POST /local/offer: signed kind 30421 only", () => {
  it("rejects an unsigned body and a wrong kind", async () => {
    const { sk, d } = await stall();
    const unsigned = await post("/local/offer", { event: { kind: 30421, created_at: 1, tags: [["d", "x"], ["a", `30420:${pkOf(sk)}:${d}`]], content: JSON.stringify(OFFER_FIELDS) } });
    expect(unsigned.status).toBe(400);
    expect(unsigned.body.ok).toBe(false);
    // The four fields as an unsigned form post are refused too.
    expect((await post("/local/offer", OFFER_FIELDS)).status).toBe(400);
    const wrongKind = await post("/local/offer", { event: card(sk, {}, d) });
    expect(wrongKind.status).toBe(400);
    expect(code(wrongKind.body)).toBe("bad_kind");
  });

  it("rejects an unknown content key, a newline and HTML", async () => {
    const { sk, d } = await stall();
    for (const bad of [{ score: 5 }, { rank: 1 }, { file: "x.png" }, { tip: 10 }, { paid: true }, { host: "me" }, { name: "two\nlines" }, { price: "<b>cheap</b>" }, { note: "a\rb" }]) {
      const r = await post("/local/offer", { event: offer(sk, d, "tamales", bad) });
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    // Exactly one d tag and exactly one a tag.
    expect(code((await post("/local/offer", { event: offer(sk, d, "tamales", {}, undefined, [["d", "second"]]) })).body)).toBe("bad_d");
  });

  it("refuses someone else's stall (not_your_stall) and a stall that is not stored (stall_missing)", async () => {
    const owner = await stall();
    const other = secp.utils.randomSecretKey();
    const notMine = sign(30421, [["d", "tamales"], ["a", `30420:${owner.pk}:${owner.d}`]], JSON.stringify(OFFER_FIELDS), other);
    const r = await post("/local/offer", { event: notMine });
    expect(r.status).toBe(400);
    expect(code(r.body)).toBe("not_your_stall");
    const missing = await post("/local/offer", { event: offer(other, "no-such-stall", "tamales") });
    expect(missing.status).toBe(400);
    expect(code(missing.body)).toBe("stall_missing");
  });

  it("a valid signed offer shows under that card on /local and in /local.json offers", async () => {
    const { sk, pk, d } = await stall();
    const ev = offer(sk, d, "tamales", { note: "Tuesdays only", link: "https://example.org/rosa" });
    const r = await post("/local/offer", { event: ev });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.status).toBe("stored");
    const posted = r.body.offer as Record<string, unknown>;
    expect(posted).toEqual({ id: ev.id, pubkey: pk, d: "tamales", stall_d: d, name: "A dozen tamales", price: "$18 or 20k sats", note: "Tuesdays only", link: "https://example.org/rosa", created_at: ev.created_at, category: "toys-games", tags: [] });
    for (const k of ["score", "rank", "tip", "paid", "host"]) expect(k in posted, k).toBe(false);

    const h = await page("/local");
    expect(h).toContain('data-testid="stall-offers"');
    expect(h).toContain('data-testid="stall-offer"');
    expect(h).toContain("A dozen tamales");
    expect(h).toContain("$18 or 20k sats");

    const list = await items();
    expect(list).toHaveLength(1);
    const offers = list[0]!.offers as Record<string, unknown>[];
    expect(offers).toHaveLength(1);
    expect(offers[0]).toEqual(posted);
    for (const k of ["score", "rank", "tip", "paid", "host"]) expect(k in offers[0]!, k).toBe(false);
  });

  it("keeps the card order, and a card with no offer shows none", async () => {
    const t = Math.floor(Date.now() / 1000);
    const a = await stall(undefined, "card-a", t - 120);
    const b = await stall(undefined, "card-b", t - 60);
    expect((await post("/local/offer", { event: offer(a.sk, a.d, "apples", {}, t) })).status).toBe(200);
    const list = await items();
    expect(list.map((x) => x.pubkey)).toEqual([b.pk, a.pk]); // newest card first: the offer moved nothing
    const byCard = new Map(list.map((x) => [x.pubkey, x.offers as unknown[]]));
    expect(byCard.get(a.pk)).toHaveLength(1);
    expect(byCard.get(b.pk)).toEqual([]);
    // The list is not rendered for a card that has no offers.
    const h = await page("/local");
    expect(h.split('data-testid="stall-offers"').length - 1).toBe(1);
  });

  it("a newer same pubkey+d replaces, an older one does not, the same event id is a duplicate", async () => {
    const { sk, d } = await stall();
    const t = Math.floor(Date.now() / 1000);
    expect((await post("/local/offer", { event: offer(sk, d, "tamales", { name: "First" }, t) })).status).toBe(200);
    const older = await post("/local/offer", { event: offer(sk, d, "tamales", { name: "Older" }, t - 60) });
    expect(older.status).toBe(200);
    expect(older.body.status).toBe("kept");
    let offers = (await items())[0]!.offers as Record<string, unknown>[];
    expect(offers).toHaveLength(1);
    expect(offers[0]!.name).toBe("First");
    const newer = await post("/local/offer", { event: offer(sk, d, "tamales", { name: "Newer" }, t + 60) });
    expect(newer.status).toBe(200);
    expect(newer.body.status).toBe("stored");
    offers = (await items())[0]!.offers as Record<string, unknown>[];
    expect(offers).toHaveLength(1);
    expect(offers[0]!.name).toBe("Newer");
    const again = await post("/local/offer", { event: offer(sk, d, "tamales", { name: "Newer" }, t + 60) });
    expect(again.body.status).toBe("duplicate");
    expect(((await items())[0]!.offers as unknown[]).length).toBe(1);
  });

  it("a replace may move the offer to another own stall, unless that card already holds 20 slugs", async () => {
    const t = Math.floor(Date.now() / 1000);
    const a = await stall(undefined, "card-a", t - 120);
    const b = await stall(a.sk, "card-b", t - 110);
    expect((await post("/local/offer", { event: offer(a.sk, a.d, "tamales", {}, t) })).status).toBe(200);
    expect((await post("/local/offer", { event: offer(a.sk, a.d, "moving", {}, t) })).status).toBe(200);
    const moved = await post("/local/offer", { event: offer(a.sk, b.d, "tamales", {}, t + 60) });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((moved.body.offer as { stall_d: string }).stall_d).toBe(b.d);
    // card-b now holds one slug; fill it to the cap, then a move onto it would be a 21st.
    for (let i = 0; i < OFFER_LIMITS.perStall - 1; i++) {
      expect((await post("/local/offer", { event: offer(a.sk, b.d, `fill-${i}`, {}, t) })).status).toBe(200);
    }
    const blocked = await post("/local/offer", { event: offer(a.sk, b.d, "moving", {}, t + 120) });
    expect(blocked.status).toBe(400);
    expect(code(blocked.body)).toBe("offer_cap");
  });

  it("stores the price it was signed with and orders a card's offers by created_at, not by the price text", async () => {
    const { sk, d } = await stall();
    const t = Math.floor(Date.now() / 1000);
    // The higher price text came first: created_at decides, never the price.
    expect((await post("/local/offer", { event: offer(sk, d, "old-expensive", { price: "999" }, t - 60) })).status).toBe(200);
    expect((await post("/local/offer", { event: offer(sk, d, "new-cheap", { price: "9" }, t) })).status).toBe(200);
    let offers = (await items())[0]!.offers as { d: string; price: string }[];
    expect(offers.map((o) => o.d)).toEqual(["new-cheap", "old-expensive"]);
    expect(offers.map((o) => o.price)).toEqual(["9", "999"]);
    // Two offers with the same created_at fall back to the event id ascending.
    const x = offer(sk, d, "tie-a", { price: "1x" }, t - 120);
    const y = offer(sk, d, "tie-b", { price: "2x" }, t - 120);
    expect((await post("/local/offer", { event: x })).status).toBe(200);
    expect((await post("/local/offer", { event: y })).status).toBe(200);
    offers = (await items())[0]!.offers as { d: string; price: string }[];
    expect(offers.slice(0, 2).map((o) => o.d)).toEqual(["new-cheap", "old-expensive"]);
    expect(offers.slice(2).map((o) => o.d)).toEqual(x.id < y.id ? ["tie-a", "tie-b"] : ["tie-b", "tie-a"]);
  });

  it("a 30421 on a newer stranger does not move that card ahead of a followed author", async () => {
    const t = Math.floor(Date.now() / 1000);
    const followed = await stall(undefined, "followed", t - 300);
    const stranger = await stall(undefined, "stranger", t);
    expect((await post("/local/offer", { event: offer(stranger.sk, stranger.d, "loud", {}, t + 30) })).status).toBe(200);
    const viewer = secp.utils.randomSecretKey();
    const follows = sign(3, [["p", followed.pk]], "", viewer, t);
    expect((await post("/local/follows", { event: follows })).status).toBe(200);
    const ordered = await items(`/local.json?viewer=${pkOf(viewer)}`);
    expect(ordered.map((x) => x.pubkey)).toEqual([followed.pk, stranger.pk]);
    expect((ordered[0]!.offers as unknown[]).length).toBe(0);
    expect((ordered[1]!.offers as unknown[]).length).toBe(1);
  });

  it("escapes every offer field on the way out", async () => {
    const { sk, d } = await stall();
    expect((await post("/local/offer", { event: offer(sk, d, "escaped", { name: "Tom & Jerry's \"deal\"", note: "5th & Main", price: "18 & up" }) })).status).toBe(200);
    const h = await page("/local");
    expect(h).toContain("Tom &amp; Jerry's &quot;deal&quot;");
    expect(h).toContain("18 &amp; up");
    expect(h).not.toContain('<a href="javascript');
  });

  it("a 21st new slug on one stall is offer_cap, and replacing one of the 20 is allowed", async () => {
    const { sk, d } = await stall();
    const t = Math.floor(Date.now() / 1000);
    for (let i = 0; i < OFFER_LIMITS.perStall; i++) {
      const r = await post("/local/offer", { event: offer(sk, d, `slug-${i}`, { price: `${i}` }, t) });
      expect(r.status, `slug-${i}`).toBe(200);
    }
    expect(((await items())[0]!.offers as unknown[]).length).toBe(20);
    const over = await post("/local/offer", { event: offer(sk, d, "slug-20", {}, t) });
    expect(over.status).toBe(400);
    expect(code(over.body)).toBe("offer_cap");
    const replace = await post("/local/offer", { event: offer(sk, d, "slug-0", { name: "Replaced" }, t + 60) });
    expect(replace.status, JSON.stringify(replace.body)).toBe(200);
    expect(replace.body.status).toBe("stored");
    expect(((await items())[0]!.offers as unknown[]).length).toBe(20);
  });

  it("a 21st slug is refused for a second card of the same author too, and the first card is untouched", async () => {
    const t = Math.floor(Date.now() / 1000);
    const a = await stall(undefined, "card-1");
    const b = await stall(a.sk, "card-2");
    for (let i = 0; i < OFFER_LIMITS.perStall; i++) expect((await post("/local/offer", { event: offer(a.sk, b.d, `cap-${i}`, {}, t) })).status).toBe(200);
    expect(code((await post("/local/offer", { event: offer(a.sk, b.d, "cap-20", {}, t) })).body)).toBe("offer_cap");
    expect((await post("/local/offer", { event: offer(a.sk, a.d, "free-on-a", {}, t) })).status).toBe(200);
  });
});

describe("/local page: the offer form and the signer script", () => {
  it("loads /km-offer.js with an integrity hash, keeps the stall form, and never asks for an nsec", async () => {
    const h = await page("/local");
    expect(h).toContain('src="/km-offer.js" integrity="sha384-');
    expect(h).toContain('crossorigin="anonymous"');
    expect(h).toContain('data-testid="offer-form"');
    expect(h).toContain('data-testid="stall-form"');
    expect(h).toContain("30421");
    expect(h).not.toContain("signEvent");
    expect(h).not.toMatch(/name="nsec"/i);
    for (const f of ["stall", "item", "name", "price", "note", "link"]) expect(h, f).toContain(`name="${f}"`);
  });

  it("a card with no offers does not render the offers list", async () => {
    await stall();
    const h = await page("/local");
    expect(h).toContain('data-testid="stall-card"');
    expect(h).not.toContain('data-testid="stall-offers"');
    expect(h).not.toContain("No stalls listed yet.");
    expect(h).toContain("Agents can find these. A person has to show up to finish.");
  });
});

describe("relay ingest of kind 30421", () => {
  it("buildFilters asks for 30420 and 30421 in one O(1) filter", () => {
    const f = buildFilters({ domains: new Set(["store.example"]) } as IngestCtx, 0);
    const stall = f.find((filt) => Array.isArray((filt as { kinds?: number[] }).kinds) && (filt as { kinds: number[] }).kinds.includes(30421));
    expect(stall).toEqual({ kinds: [30420, 30421], since: 0 });
    expect(JSON.stringify(["REQ", "km-cu-stall", stall]).length).toBeLessThan(65536);
  });

  it("validates a 30421 through the same parser and returns d: null", () => {
    const ctx = { domains: new Set(["store.google.com"]) } as IngestCtx;
    const sk = secp.utils.randomSecretKey();
    expect(validateRelayEvent(offer(sk, "tuesdays", "tamales"), ctx)).toEqual({ ok: true, d: null });
    expect(validateRelayEvent(offer(sk, "tuesdays", "tamales", { score: 5 }), ctx).ok).toBe(false);
    expect(validateRelayEvent(offer(sk, "tuesdays", "tamales", {}, undefined, [["score", "5"]]), { domains: new Set() } as IngestCtx).ok).toBe(true);
  });

  it("stores a 30421 in a batch that also carries its stall card, with nostr_events.d null", async () => {
    const ctx = { domains: new Set() } as IngestCtx;
    const sk = secp.utils.randomSecretKey();
    const stallEv = card(sk, {}, "relay-stall");
    const offerEv = offer(sk, "relay-stall", "relay-tamales");
    const r = await ingestEvents(env.DB, [{ ev: stallEv as never, relay: "wss://relay.one.test" }, { ev: offerEv as never, relay: "wss://relay.one.test" }], ctx);
    expect(r.accepted).toBe(2);
    expect(r.rejected).toBe(0);
    const row = await env.DB.prepare("SELECT kind, d FROM nostr_events WHERE id = ?").bind(offerEv.id).first<{ kind: number; d: string | null }>();
    expect(row).toEqual({ kind: 30421, d: null });
    const stored = await env.DB.prepare("SELECT pubkey, d, stall_d FROM stall_offers WHERE id = ?").bind(offerEv.id).first<Record<string, unknown>>();
    expect(stored).toEqual({ pubkey: pkOf(sk), d: "relay-tamales", stall_d: "relay-stall" });
    expect(((await items())[0]!.offers as unknown[]).length).toBe(1);
    // Re-seeing the same event is the ordinary duplicate path and stores nothing new.
    const again = await ingestEvents(env.DB, [{ ev: offerEv as never, relay: "wss://relay.two.test" }], ctx);
    expect(again.duplicate).toBe(1);
    expect(((await env.DB.prepare("SELECT COUNT(*) AS n FROM stall_offers").first<{ n: number }>())?.n)).toBe(1);
  });

  it("refuses a 30421 when the stall card is neither stored nor in the batch", async () => {
    const ctx = { domains: new Set() } as IngestCtx;
    const sk = secp.utils.randomSecretKey();
    const offerEv = offer(sk, "no-such-stall", "lonely");
    const r = await ingestEvents(env.DB, [{ ev: offerEv as never, relay: "wss://relay.one.test" }], ctx);
    expect(r.accepted).toBe(0);
    expect(r.rejected).toBe(1);
    expect(await env.DB.prepare("SELECT id FROM nostr_events WHERE id = ?").bind(offerEv.id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM stall_offers WHERE id = ?").bind(offerEv.id).first()).toBeNull();
  });

  it("applies the 20-slug cap inside one batch", async () => {
    const ctx = { domains: new Set() } as IngestCtx;
    const sk = secp.utils.randomSecretKey();
    const t = Math.floor(Date.now() / 1000);
    const batch = [{ ev: card(sk, {}, "cap-stall", t) as never, relay: "wss://relay.one.test" },
      ...Array.from({ length: 21 }, (_, i) => ({ ev: offer(sk, "cap-stall", `cap-${i}`, {}, t) as never, relay: "wss://relay.one.test" }))];
    const r = await ingestEvents(env.DB, batch, ctx);
    expect(r.accepted).toBe(21);
    expect(r.rejected).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM stall_offers").first<{ n: number }>())?.n).toBe(20);
  });
});

describe("llms.txt and /offers stay put", () => {
  it("names /q before /local, says there is no score, and says the crawler draft is not served", async () => {
    const t = await (await SELF.fetch(`${O}/llms.txt`)).text();
    const full = await (await SELF.fetch(`${O}/llms-full.txt`)).text();
    const shelf = full.split("\n").find((l) => l.includes("/local : the in-person shelf"));
    expect(shelf, "llms.txt documents /local").toBeTruthy();
    expect(shelf!).toContain("offers");
    expect(shelf!).toContain("/local/offer");
    expect(shelf!).toContain("there is no score");
    expect(shelf!).toContain("/q and /check");
    const opening = t.slice(t.indexOf("This map has two shelves."), t.indexOf("\n", t.indexOf("This map has two shelves.")));
    expect(opening.indexOf("/q")).toBeGreaterThan(-1);
    expect(opening.indexOf("/q")).toBeLessThan(opening.indexOf("/local"));
    const draftLine = full.split("\n").find((l) => l.includes("crawler product-offer draft"));
    expect(draftLine, "llms.txt splits the draft sentence").toBeTruthy();
    expect(draftLine!).toMatch(/not served/);
    expect(full).toContain("30420:");
  });

  it("a stored stall offer does not need to appear on GET /offers", async () => {
    const { sk, d } = await stall();
    expect((await post("/local/offer", { event: offer(sk, d, "tamales", { name: "Zzqx stall offer only" }) })).status).toBe(200);
    const r = await SELF.fetch(`${O}/offers?q=tamales`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { items?: { name?: string }[] };
    expect((body.items ?? []).some((i) => (i.name ?? "").includes("Zzqx stall offer only"))).toBe(false);
  });
});
