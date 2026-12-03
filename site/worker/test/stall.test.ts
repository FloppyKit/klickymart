/** GO-KM-STALL: the thin in-person stall card (kind 30420) and the viewer's own kind-3 follow list.
 *  Only a signed event is accepted; the six fields are never an unsigned form post. There is no score and no rank: the
 *  one order is the viewer's own follows first, then newest first. */
import { describe, expect, it, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nostrEventId } from "../src/nostr-verify";
import { ingestEvents, validateRelayEvent, type IngestCtx } from "../src/relay-ingest";

const O = "https://example.com";
const WALL = "Agents can find these. A person has to show up to finish.";

// Locally generated throwaway keys only; nothing here is published anywhere.
function sign(kind: number, tags: string[][], content: string, sk = secp.utils.randomSecretKey(), created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  const ev = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}

// GO-KM-AREA: a new kind 30420 must carry a country, so every fixture here signs one.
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

beforeEach(async () => {
  try { await env.DB.prepare("DELETE FROM stall_cards").run(); } catch { /* migration pending */ }
  try { await env.DB.prepare("DELETE FROM nostr_events WHERE kind = 30420").run(); } catch { /* migration pending */ }
  try { await env.DB.prepare("DELETE FROM stall_follows").run(); } catch { /* migration pending */ }
});

describe("/local with an empty database", () => {
  it("keeps the wall, the empty sentence and items: []", async () => {
    const h = await page("/local");
    expect(h).toContain("<h1>Meet in person.</h1>");
    expect(h).toContain('data-testid="local-wall"');
    expect(h).toContain(WALL);
    expect(h).toContain('data-testid="local-empty"');
    expect(h).toContain("No stalls listed yet.");
    expect(h).not.toContain('data-testid="stall-card"');
    const j = await json("/local.json");
    expect(j).toEqual({ ok: true, shelf: "local", items: [], wall: WALL, filter: { country: null, metro: null } });
  });

  it("the post form takes six fields and never asks for an nsec", async () => {
    const h = await page("/local");
    expect(h).toContain('src="/km-stall.js"');
    expect(h).not.toContain('signEvent');
    for (const f of ["name", "offer", "place", "when", "pay", "link"]) expect(h, f).toContain(`name="${f}"`);
    expect(h).toContain("30420");
    expect(h).not.toMatch(/name="nsec"/i);
    expect(h).not.toMatch(/type="password"/i);
  });
});

describe("POST /local: signed kind 30420 only", () => {
  it("rejects an unsigned card", async () => {
    const r = await post("/local", { event: { kind: 30420, created_at: 1, tags: [["d", "x"]], content: JSON.stringify(FIELDS) } });
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
  });

  it("rejects the six fields as an unsigned form post", async () => {
    const r = await post("/local", FIELDS);
    expect(r.status).toBe(400);
  });

  it("rejects a wrong kind", async () => {
    const ev = sign(30421, [["d", "tuesdays"]], JSON.stringify({ ...FIELDS, category: "toys-games" }));
    const r = await post("/local", { event: ev });
    expect(r.status).toBe(400);
    expect(String((r.body.error as { message: string }).message)).toMatch(/wrong kind/);
  });

  it("rejects an unknown content key, a newline and HTML", async () => {
    for (const bad of [{ score: 5 }, { rank: 1 }, { file: "x.png" }, { name: "two\nlines" }, { offer: "<b>cheap</b>" }]) {
      const r = await post("/local", { event: card(undefined, bad) });
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("stores a valid signed card and shows it on /local and /local.json", async () => {
    const ev = card();
    const r = await post("/local", { event: ev });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const h = await page("/local");
    expect(h).toContain("Rosa's tamales");
    expect(h).toContain("Corner of 5th and Main");
    expect(h).toContain(ev.pubkey);
    expect(h).not.toContain("No stalls listed yet.");
    expect(h).toContain('data-testid="stall-card"');
    const j = await json("/local.json");
    const items = j.items as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    // GO-KM-OFFER: every item gains `offers`, [] when the card has none (this card has no offer on it).
    expect(items[0]).toEqual({ id: ev.id, pubkey: ev.pubkey, d: "tuesdays", ...FIELDS, link: null, created_at: ev.created_at, offers: [], country: "us", metro: null });
    expect("score" in items[0]!).toBe(false);
    expect("rank" in items[0]!).toBe(false);
  });

  it("a newer same pubkey+d replaces, an older one does not, the same id is idempotent", async () => {
    const sk = secp.utils.randomSecretKey();
    const t = Math.floor(Date.now() / 1000);
    expect((await post("/local", { event: card(sk, { name: "First" }, "stall", t) })).status).toBe(200);
    expect((await post("/local", { event: card(sk, { name: "Older" }, "stall", t - 60) })).status).toBe(200);
    let items = (await json("/local.json")).items as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]!.name).toBe("First");
    expect((await post("/local", { event: card(sk, { name: "Newer" }, "stall", t + 60) })).status).toBe(200);
    items = (await json("/local.json")).items as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]!.name).toBe("Newer");
    const again = await post("/local", { event: card(sk, { name: "Newer" }, "stall", t + 60) });
    expect(again.status).toBe(200);
    expect(again.body.status).toBe("duplicate");
    items = (await json("/local.json")).items as Record<string, unknown>[];
    expect(items).toHaveLength(1);
  });

  it("escapes stored fields on the way out", async () => {
    await post("/local", { event: card(undefined, { name: "Tom & Jerry's \"shop\"", place: "5th & Main" }) });
    const h = await page("/local");
    expect(h).toContain("Tom &amp; Jerry's &quot;shop&quot;");
    expect(h).toContain("5th &amp; Main");
    expect(h).not.toContain('<a href="javascript');
  });
});

describe("relay ingest", () => {
  it("accepts a 30420 only through the same validator and leaves nostr_events.d null", async () => {
    const ctx = { domains: new Set(["store.google.com"]) } as IngestCtx;
    const good = card();
    expect(validateRelayEvent(good, ctx)).toEqual({ ok: true, d: null });
    expect(validateRelayEvent(card(undefined, { score: 5 }), ctx).ok).toBe(false);
    const r = await ingestEvents(env.DB, [{ ev: good as never, relay: "wss://relay.one.test" }], ctx);
    expect(r.accepted).toBe(1);
    const row = await env.DB.prepare("SELECT kind, d FROM nostr_events WHERE id = ?").bind(good.id).first<{ kind: number; d: string | null }>();
    expect(row).toEqual({ kind: 30420, d: null });
    expect(((await json("/local.json")).items as unknown[]).length).toBe(1);
  });
});

describe("POST /local/follows: one signed kind 3", () => {
  it("rejects a bare list of pubkeys", async () => {
    const r = await post("/local/follows", { pubkeys: ["a".repeat(64)] });
    expect(r.status).toBe(400);
  });

  it("rejects a wrong kind", async () => {
    const r = await post("/local/follows", { event: card() });
    expect(r.status).toBe(400);
  });

  it("stores the p tags of a signed kind 3", async () => {
    const viewer = secp.utils.randomSecretKey();
    const viewerPk = bytesToHex(secp.schnorr.getPublicKey(viewer));
    const followed = bytesToHex(secp.schnorr.getPublicKey(secp.utils.randomSecretKey()));
    const r = await post("/local/follows", { event: follows(viewer, [followed, followed]) });
    expect(r.status).toBe(200);
    expect((r.body.follows as { pubkey: string }).pubkey).toBe(viewerPk);
    expect((r.body.follows as { count: number }).count).toBe(1);
  });
});

describe("order: follows first, otherwise newest first", () => {
  it("a followed author comes before a newer stranger, and a missing viewer is newest-first", async () => {
    const t = Math.floor(Date.now() / 1000);
    const followedSk = secp.utils.randomSecretKey();
    const strangerSk = secp.utils.randomSecretKey();
    const followedPk = bytesToHex(secp.schnorr.getPublicKey(followedSk));
    const strangerPk = bytesToHex(secp.schnorr.getPublicKey(strangerSk));
    expect((await post("/local", { event: card(followedSk, { name: "Followed" }, "followed", t - 300) })).status).toBe(200);
    expect((await post("/local", { event: card(strangerSk, { name: "Stranger" }, "stranger", t) })).status).toBe(200);

    const plain = (await json("/local.json")).items as Record<string, unknown>[];
    expect(plain.map((x) => x.pubkey)).toEqual([strangerPk, followedPk]);

    const viewer = secp.utils.randomSecretKey();
    expect((await post("/local/follows", { event: follows(viewer, [followedPk]) })).status).toBe(200);
    const viewerPk = bytesToHex(secp.schnorr.getPublicKey(viewer));
    const keyed = await SELF.fetch(`${O}/local.json?viewer=${viewerPk}`);
    const body = (await keyed.json()) as { items: Record<string, unknown>[] };
    expect(body.items.map((x) => x.pubkey)).toEqual([followedPk, strangerPk]);
    expect(keyed.headers.get("Cache-Control")).toBe("private, no-store");
    const plainHeaders = await SELF.fetch(`${O}/local.json`);
    expect(plainHeaders.headers.get("Cache-Control")).toContain("public");

    // A viewer with no stored kind 3 gets the plain newest-first order, not a guess.
    const strangerViewer = bytesToHex(secp.schnorr.getPublicKey(secp.utils.randomSecretKey()));
    const none = (await json(`/local.json?viewer=${strangerViewer}`)).items as Record<string, unknown>[];
    expect(none.map((x) => x.pubkey)).toEqual([strangerPk, followedPk]);
  });

  it("a follow list longer than the old SQL variable cap still puts the followed author first", async () => {
    const t = Math.floor(Date.now() / 1000);
    const followedSk = secp.utils.randomSecretKey();
    const strangerSk = secp.utils.randomSecretKey();
    const followedPk = bytesToHex(secp.schnorr.getPublicKey(followedSk));
    const strangerPk = bytesToHex(secp.schnorr.getPublicKey(strangerSk));
    expect((await post("/local", { event: card(followedSk, { name: "Followed" }, "followed-long", t - 300) })).status).toBe(200);
    expect((await post("/local", { event: card(strangerSk, { name: "Stranger" }, "stranger-long", t) })).status).toBe(200);
    const pads = Array.from({ length: 120 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    const viewer = secp.utils.randomSecretKey();
    const viewerPk = bytesToHex(secp.schnorr.getPublicKey(viewer));
    expect((await post("/local/follows", { event: follows(viewer, [followedPk, ...pads]) })).status).toBe(200);
    const items = (await json(`/local.json?viewer=${viewerPk}`)).items as Record<string, unknown>[];
    expect(items.map((x) => x.pubkey)).toEqual([followedPk, strangerPk]);
  });

  it("orders inside a band by created_at desc, then event id ascending", async () => {
    const sk = secp.utils.randomSecretKey();
    const t = Math.floor(Date.now() / 1000);
    const a = card(sk, { name: "A" }, "a", t);
    const b = card(sk, { name: "B" }, "b", t);
    await post("/local", { event: a });
    await post("/local", { event: b });
    const items = (await json("/local.json")).items as Record<string, unknown>[];
    expect(items.map((x) => x.id)).toEqual([a.id, b.id].sort());
  });
});

describe("llms.txt still points agents at /q first", () => {
  it("says /local is not the agent default and there is no score", async () => {
    const t = await (await SELF.fetch(`${O}/llms.txt`)).text();
    const shelf = t.split("\n").find((l) => l.includes("/local : the in-person shelf"));
    expect(shelf, "llms.txt documents /local").toBeTruthy();
    expect(shelf!).toContain("/local.json");
    expect(shelf!).toContain("not the agent default");
    expect(shelf!).toContain("there is no score");
    expect(shelf!).toContain("a person has to show up to finish");
    expect(shelf!).toContain("/q and /check");
    const opening = t.slice(t.indexOf("This map has two shelves."), t.indexOf("\n", t.indexOf("This map has two shelves.")));
    expect(opening.indexOf("/q")).toBeGreaterThan(-1);
    expect(opening.indexOf("/q")).toBeLessThan(opening.indexOf("/local"));
  });
});
