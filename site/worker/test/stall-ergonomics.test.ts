/** GO-KM-STALL-ERGONOMICS-1: MCP stall/offer tools, SRI, CSP, and #draft= handoff. */
import { describe, expect, it, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import stallJs from "../../public/km-stall.js?raw";
import offerJs from "../../public/km-offer.js?raw";
import { nostrEventId } from "../src/nostr-verify";
import { LOCAL_WALL, OFFER_JS_SRI, STALL_JS_SRI } from "../src/render/pages";
import { LOCAL_SHELF_WALL } from "../src/stall-mcp";
import { OFFER_LIMITS } from "../src/offer";

const O = "https://example.com";
const ORIGIN = "https://klickymart.com";
const NSEC = "nsec1" + "q".repeat(20);
const XPRV = "xprv" + "9".repeat(20);

function sign(kind: number, tags: string[][], content: string, sk = secp.utils.randomSecretKey(), created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  const ev = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}

async function mcp(name: string, args: Record<string, unknown>) {
  const r = await SELF.fetch(`${O}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await r.json() as { result?: { structuredContent: Record<string, unknown>; isError?: boolean } };
  return j.result?.structuredContent ?? {};
}

async function countCards() {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM stall_cards").first<{ n: number }>();
  return row?.n ?? 0;
}

function b64urlDecode(s: string): string {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = pad + "=".repeat((4 - (pad.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

beforeEach(async () => {
  for (const sql of ["DELETE FROM stall_offers", "DELETE FROM stall_cards", "DELETE FROM stall_follows", "DELETE FROM nostr_events WHERE kind IN (30420, 30421, 3)"]) {
    try { await env.DB.prepare(sql).run(); } catch { /* migration pending */ }
  }
});

describe("MCP local shelf tools", () => {
  it("builds a stall with an auto slug, rejects secrets, country, and metro, and hands off via #draft=", async () => {
    const built = await mcp("build_stall_event", {
      name: "Sunrise Sourdough",
      offer: "Country loaves & bagels",
      place: "Brooklyn Farmers Market, Stand 4",
      when: "Sat 8am-1pm",
      pay: "Cash, Lightning (you@wallet.com)",
      country: "US",
      metro: "New-York",
      link: "https://example.com/sourdough",
      created_at: 1_700_000_000,
    });
    expect(built.ok).toBe(true);
    expect(built.slug).toBe("sunrise-sourdough");
    const ev = built.unsigned_event as { kind: number; created_at: number; tags: string[][]; content: string };
    expect(ev.kind).toBe(30420);
    expect(ev.created_at).toBe(1_700_000_000);
    expect(ev.tags).toEqual([["d", "sunrise-sourdough"]]);
    const content = JSON.parse(ev.content) as Record<string, string>;
    expect(Object.keys(content).sort()).toEqual(["country", "link", "metro", "name", "offer", "pay", "place", "when"]);
    expect(content.country).toBe("us");
    expect(content.metro).toBe("new-york");
    expect(content).not.toHaveProperty("score");
    const urls = built.human_sign_urls as { local: string; client: string };
    expect(urls.local.startsWith(`${ORIGIN}/local#draft=`)).toBe(true);
    expect(urls.client.startsWith(`${ORIGIN}/client/#draft=`)).toBe(true);
    expect(urls.local).not.toContain("?draft=");
    expect(urls.client).not.toContain("?draft=");
    expect(JSON.stringify(urls)).not.toContain("nsec");
    expect(JSON.stringify(urls)).not.toContain("xprv");
    const decoded = JSON.parse(b64urlDecode(urls.local.split("#draft=")[1]!)) as { type: string; d: string; name: string };
    expect(decoded.type).toBe("stall");
    expect(decoded.d).toBe("sunrise-sourdough");
    expect(decoded.name).toBe("Sunrise Sourdough");
    expect((built.checklist as unknown[]).length).toBe(3);
    expect((built.publish as { mcp_submit_tool: string }).mcp_submit_tool).toBe("submit_stall");

    const cafe = await mcp("build_stall_event", {
      name: "Niño Bakery", offer: "Pan dulce", place: "Stand 4", when: "Sat", pay: "cash", country: "mx",
    });
    expect(cafe.slug).toBe("nino-bakery");
    const bang = await mcp("build_stall_event", {
      name: "!!!", offer: "marks", place: "here", when: "now", pay: "cash", country: "mx",
    });
    expect(bang.slug).toBe("stall");

    const uk = await mcp("build_stall_event", { name: "A", offer: "B", place: "C", when: "D", pay: "E", country: "uk" });
    expect(uk.ok).toBe(false);
    expect(JSON.stringify(uk)).toContain("list_local_stalls");
    expect(JSON.stringify(uk)).toContain("include_lists");
    const metro = await mcp("build_stall_event", { name: "A", offer: "B", place: "C", when: "D", pay: "E", country: "us", metro: "brooklyn" });
    expect(metro.ok).toBe(false);
    expect(JSON.stringify(metro)).toContain("include_lists");

    for (const tool of ["build_stall_event", "build_offer_event", "submit_stall", "submit_offer", "list_local_stalls"] as const) {
      const nsec = await mcp(tool, { name: NSEC, offer: "x", place: "x", when: "x", pay: "x", country: "us", stall_d: "s", price: "1", category: "books", event: { kind: 1 }, viewer: NSEC });
      expect(nsec.ok, tool).toBe(false);
      expect(JSON.stringify(nsec)).toContain("secret");
      const xprv = await mcp(tool, { name: "ok", offer: XPRV, place: "x", when: "x", pay: "x", country: "us", stall_d: "s", price: "1", category: "books", event: { note: XPRV } });
      expect(xprv.ok, tool).toBe(false);
    }
  });

  it("suggests categories, derives an offer slug, and does not auto-include a pubkey", async () => {
    const bad = await mcp("build_offer_event", { stall_d: "sunrise-sourdough", name: "Loaf", price: "$8 / loaf", category: "bookz" });
    expect(bad.ok).toBe(false);
    const suggestions = ((bad.error as { suggestions?: string[] }).suggestions) ?? [];
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.length).toBeLessThanOrEqual(5);
    expect(suggestions).toContain("books");
    expect(JSON.stringify(bad)).toContain("list_local_stalls");

    const built = await mcp("build_offer_event", {
      stall_d: "Sunrise-Sourdough",
      name: "Country Loaf",
      price: "$8 / loaf",
      category: "Books",
      tags: ["fresh", "saturday"],
      note: "Still warm",
      created_at: 1_700_000_100,
    });
    expect(built.ok).toBe(true);
    expect(built.slug).toBe("country-loaf");
    expect(built.needs_pubkey_in_a_tag).toBe(true);
    const ev = built.unsigned_event as { kind: number; tags: string[][]; content: string };
    expect(ev.kind).toBe(30421);
    expect(ev.tags[0]).toEqual(["d", "country-loaf"]);
    expect(ev.tags[1]![1]).toBe("30420:<YOUR_64_HEX_PUBKEY>:sunrise-sourdough");
    const content = JSON.parse(ev.content) as Record<string, unknown>;
    expect(content).toEqual({ name: "Country Loaf", price: "$8 / loaf", category: "books", tags: ["fresh", "saturday"], note: "Still warm" });
    const urls = built.human_sign_urls as { local: string; client: string };
    expect(urls.local).toContain("#draft=");
    expect(urls.local).not.toContain("?draft=");
    const handoff = JSON.parse(b64urlDecode(urls.client.split("#draft=")[1]!)) as { type: string; stall: string; item: string };
    expect(handoff).toMatchObject({ type: "offer", stall: "sunrise-sourdough", item: "country-loaf" });
  });

  it("dry_run validates without writing, then submit and list round-trip follows, cap, and ownership", async () => {
    const before = await countCards();
    const sk = secp.utils.randomSecretKey();
    const pk = bytesToHex(secp.schnorr.getPublicKey(sk));
    const built = await mcp("build_stall_event", {
      name: "Sunrise Sourdough", offer: "Loaves", place: "Brooklyn Farmers Market, Stand 4", when: "Sat 8am-1pm", pay: "cash", country: "us", metro: "new-york", pubkey: pk, created_at: 1_700_000_000,
    });
    const unsigned = built.unsigned_event as { kind: number; created_at: number; tags: string[][]; content: string; pubkey?: string };
    expect(unsigned.pubkey).toBe(pk);
    const signed = sign(unsigned.kind, unsigned.tags, unsigned.content, sk, unsigned.created_at);
    const dry = await mcp("submit_stall", { event: signed, dry_run: true });
    expect(dry).toMatchObject({ ok: true, status: "valid_dry_run" });
    expect((dry.card as { d: string }).d).toBe("sunrise-sourdough");
    expect(await countCards()).toBe(before);

    const stored = await mcp("submit_stall", { event: signed });
    expect(stored.ok).toBe(true);
    expect(stored.url).toBe(`${ORIGIN}/local`);
    expect(String(stored.relay_note)).toContain("wss://relay.klickymart.com");
    expect(await countCards()).toBe(before + 1);

    const older = sign(30420, [["d", "older"]], JSON.stringify({
      name: "Older stand", offer: "Jam", place: "Stand 9", when: "Sun", pay: "cash", country: "us",
    }), secp.utils.randomSecretKey(), 1_600_000_000);
    expect((await mcp("submit_stall", { event: older })).ok).toBe(true);

    const offerBuilt = await mcp("build_offer_event", {
      stall_d: "sunrise-sourdough", name: "Country Loaf", price: "$8", category: "books", pubkey: pk, d: "loaf", created_at: 1_700_000_200,
    });
    expect(offerBuilt.needs_pubkey_in_a_tag).toBe(false);
    const offerUnsigned = offerBuilt.unsigned_event as { kind: number; created_at: number; tags: string[][]; content: string };
    const offerSigned = sign(offerUnsigned.kind, offerUnsigned.tags, offerUnsigned.content, sk, offerUnsigned.created_at);
    const offerDry = await mcp("submit_offer", { event: offerSigned, dry_run: true });
    expect(offerDry.status).toBe("valid_dry_run");
    const offersBefore = await env.DB.prepare("SELECT COUNT(*) AS n FROM stall_offers").first<{ n: number }>();
    expect(offersBefore?.n ?? 0).toBe(0);
    const posted = await mcp("submit_offer", { event: offerSigned });
    expect(posted.ok).toBe(true);
    expect(posted.url).toBe(`${ORIGIN}/local/items`);

    const stranger = secp.utils.randomSecretKey();
    const notMine = sign(30421, [["d", "steal"], ["a", `30420:${pk}:sunrise-sourdough`]], JSON.stringify({ name: "Nope", price: "1", category: "books" }), stranger, 1_700_000_300);
    const denied = await mcp("submit_offer", { event: notMine });
    expect(denied.ok).toBe(false);
    expect(JSON.stringify(denied)).toContain("not_your_stall");

    const shelf = await mcp("list_local_stalls", {});
    expect(shelf.wall).toBe(LOCAL_WALL);
    expect(shelf.wall).toBe(LOCAL_SHELF_WALL);
    expect(shelf.shelf).toBe("local");
    const items = shelf.items as Record<string, unknown>[];
    expect(items.map((i) => i.d)).toEqual(["sunrise-sourdough", "older"]);
    expect(items.every((i) => !("score" in i) && !("rank" in i))).toBe(true);
    expect((items[0]!.offers as { d: string }[])[0]!.d).toBe("loaf");

    const viewerSk = secp.utils.randomSecretKey();
    const viewer = bytesToHex(secp.schnorr.getPublicKey(viewerSk));
    const follows = sign(3, [["p", older.pubkey]], "", viewerSk, 1_700_000_400);
    const fr = await SELF.fetch(`${O}/local/follows`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: follows }) });
    expect(fr.status).toBe(200);
    const followed = await mcp("list_local_stalls", { viewer });
    expect((followed.items as { d: string }[]).map((i) => i.d)).toEqual(["older", "sunrise-sourdough"]);

    const usOnly = await mcp("list_local_stalls", { country: "us", metro: "new-york" });
    expect((usOnly.items as { d: string }[]).map((i) => i.d)).toEqual(["sunrise-sourdough"]);

    const pile = await mcp("list_local_stalls", { category: "books" });
    expect(pile.shelf).toBe("local-items");
    expect((pile.items as { d: string }[]).map((i) => i.d)).toEqual(["loaf"]);
    expect(pile.wall).toBe("Agents can find these. A person has to show up to finish.");
    const lists = await mcp("list_local_stalls", { include_lists: true });
    const valid = lists.valid_lists as { countries: { code: string }[]; us_metros: { slug: string }[]; categories: { slug: string }[] };
    expect(valid.countries.some((c) => c.code === "us")).toBe(true);
    expect(valid.us_metros.some((m) => m.slug === "new-york")).toBe(true);
    expect(valid.categories).toHaveLength(65);

    for (let i = 0; i < OFFER_LIMITS.perStall - 1; i++) {
      const extra = sign(30421, [["d", `fill-${i}`], ["a", `30420:${pk}:sunrise-sourdough`]], JSON.stringify({ name: `F${i}`, price: "1", category: "books" }), sk, 1_700_000_500 + i);
      expect((await mcp("submit_offer", { event: extra })).ok).toBe(true);
    }
    const cap = sign(30421, [["d", "one-too-many"], ["a", `30420:${pk}:sunrise-sourdough`]], JSON.stringify({ name: "Over", price: "1", category: "books" }), sk, 1_700_000_900);
    const capped = await mcp("submit_offer", { event: cap });
    expect(capped.ok).toBe(false);
    expect(JSON.stringify(capped)).toContain("offer_cap");
  });
});

describe("SRI and CSP on /local", () => {
  it("matches sha384 of the public scripts and keeps connect-src closed", async () => {
    async function sri(s: string) {
      const d = new Uint8Array(await crypto.subtle.digest("SHA-384", new TextEncoder().encode(s)));
      let bin = "";
      for (const b of d) bin += String.fromCharCode(b);
      return `sha384-${btoa(bin)}`;
    }
    expect(await sri(stallJs)).toBe(STALL_JS_SRI);
    expect(await sri(offerJs)).toBe(OFFER_JS_SRI);
    for (const path of ["/local", "/local/offer"]) {
      const r = await SELF.fetch(`${O}${path}`);
      const csp = r.headers.get("Content-Security-Policy") ?? "";
      const html = await r.text();
      expect(csp, path).toContain("connect-src 'self' wss://relay.klickymart.com wss://nos.lol wss://relay.primal.net");
      expect(csp, path).toContain("script-src 'self'");
      expect(csp, path).not.toContain("wss: ws:");
      expect(html, path).toContain(`integrity="${path === "/local" ? STALL_JS_SRI : OFFER_JS_SRI}"`);
      expect(html, path).toContain("30421");
      expect(html, path).toContain("30420");
    }
    const local = await (await SELF.fetch(`${O}/local`)).text();
    expect(local).toContain(`integrity="${STALL_JS_SRI}"`);
    expect(local).toContain(`integrity="${OFFER_JS_SRI}"`);
    expect(local).toContain('placeholder="Sunrise Sourdough"');
    expect(local).toContain('placeholder="Brooklyn Farmers Market, Stand 4"');
    expect(local).toContain('placeholder="$8 / loaf or 10,000 sats"');
    expect(local).toContain('data-testid="offer-stall-picker-wrap" hidden');
    expect(local).toContain('data-testid="copy-unsigned-stall"');
    expect(local).toContain('data-testid="open-in-client-offer"');
    expect(local).not.toContain("?draft=");
    expect(local).not.toContain("66061");
  });
});
