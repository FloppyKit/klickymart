/** GO-KM-PHASE2-RELAY-FIRST: 30420/30421 filters, ingest, and relay-first page CSP. */
import { describe, expect, it, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import stallJs from "../../public/km-stall.js?raw";
import offerJs from "../../public/km-offer.js?raw";
import { nostrEventId } from "../src/nostr-verify";
import { buildFilters, ingestEvents, INGEST_NOTE, type IngestCtx } from "../src/relay-ingest";
import { LOCAL_RELAYS, OFFER_JS_SRI, REPORT_RELAYS, STALL_JS_SRI } from "../src/render/pages";
import { APP_RELAYS } from "../src/nostr-app";

const O = "https://example.com";
const RELAY = "wss://relay.klickymart.com";

function sign(kind: number, tags: string[][], content: string, sk: Uint8Array = secp.utils.randomSecretKey(), created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  const ev = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)), sk };
}
const FIELDS = { name: "Rosa's tamales", offer: "A dozen tamales", place: "5th and Main", when: "Tuesdays", pay: "rosa@getalby.com", country: "us" };
const card = (sk = secp.utils.randomSecretKey(), d = "tuesdays") => sign(30420, [["d", d]], JSON.stringify(FIELDS), sk);
const offer = (sk: Uint8Array, stall: string, item: string, over: Record<string, unknown> = {}) => {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  return sign(30421, [["d", item], ["a", `30420:${pubkey}:${stall}`]], JSON.stringify({ name: "Tamales", price: "12 sats", category: "books", ...over }), sk);
};

async function sri(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-384", new TextEncoder().encode(s)));
  let b = "";
  for (const x of d) b += String.fromCharCode(x);
  return "sha384-" + btoa(b);
}

beforeEach(async () => {
  for (const t of ["stall_cards", "stall_offers", "nostr_events"]) {
    try { await env.DB.prepare(`DELETE FROM ${t}`).run(); } catch { /* migration pending */ }
  }
});

describe("buildFilters stalls and offers", () => {
  it("requests 30420 and 30421 in one O(1) filter", () => {
    const domains = new Set<string>();
    for (let i = 0; i < 5000; i++) domains.add(`shop${i}.example`);
    const f = buildFilters({ domains } as IngestCtx, 42, Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(64, "a")), Array.from({ length: 300 }, (_, i) => i.toString(16).padStart(64, "b")));
    const stall = f.find((filt) => Array.isArray(filt.kinds) && (filt.kinds as number[]).includes(30420));
    expect(stall).toEqual({ kinds: [30420, 30421], since: 42 });
    expect(f.length).toBeLessThanOrEqual(20);
    for (let i = 0; i < f.length; i++) {
      const frame = new TextEncoder().encode(JSON.stringify(["REQ", `km-cu-${i}`, f[i]])).byteLength;
      expect(frame).toBeLessThan(65536);
      for (const v of Object.values(f[i]!)) if (Array.isArray(v)) expect(v.length).toBeLessThanOrEqual(400);
    }
  });
});

describe("ingestEvents relay stalls and offers", () => {
  const ctx = { domains: new Set<string>() } as IngestCtx;
  it("stores a valid 30420 and a 30421 that names it", async () => {
    const sk = secp.utils.randomSecretKey();
    const stall = card(sk, "relay-stall");
    const item = offer(sk, "relay-stall", "tamales");
    const r = await ingestEvents(env.DB, [stall, item].map((ev) => ({ ev, relay: "wss://relay.klickymart.com" })), ctx);
    expect(r.accepted).toBe(2);
    expect(r.rejected).toBe(0);
    const row = await env.DB.prepare("SELECT kind, d FROM nostr_events WHERE id = ?").bind(stall.id).first<{ kind: number; d: string | null }>();
    expect(row).toEqual({ kind: 30420, d: null });
    expect(await env.DB.prepare("SELECT d FROM stall_cards WHERE id = ?").bind(stall.id).first()).toEqual({ d: "relay-stall" });
    expect(await env.DB.prepare("SELECT d, stall_d FROM stall_offers WHERE id = ?").bind(item.id).first()).toEqual({ d: "tamales", stall_d: "relay-stall" });
  });
  it("rejects a malformed offer and an offer with no stall", async () => {
    const sk = secp.utils.randomSecretKey();
    const bad = offer(sk, "missing", "lonely", { score: 9 });
    const unowned = offer(sk, "no-card", "orphan");
    const r = await ingestEvents(env.DB, [bad, unowned].map((ev) => ({ ev, relay: "wss://nos.lol" })), ctx);
    expect(r.accepted).toBe(0);
    expect(r.rejected).toBe(2);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM nostr_events").first<{ n: number }>()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM stall_offers").first<{ n: number }>()).toEqual({ n: 0 });
  });
});

describe("relay-first pages", () => {
  it("notes name the daily primary relay and not the old 5-minute damus copy", async () => {
    expect(INGEST_NOTE).toContain("wss://relay.klickymart.com");
    expect(INGEST_NOTE).toContain("wss://nos.lol");
    expect(INGEST_NOTE).toContain("wss://relay.primal.net");
    expect(INGEST_NOTE.toLowerCase()).toContain("daily");
    expect(INGEST_NOTE).not.toContain("5-minute");
    expect(INGEST_NOTE).not.toContain("damus");
    const stats = await (await SELF.fetch(`${O}/stats/ingest.json`)).json<{ note: string }>();
    expect(stats.note).toBe(INGEST_NOTE);
    const about = await (await SELF.fetch(`${O}/about`)).text();
    expect(about).toContain("wss://relay.klickymart.com");
    expect(about).toContain("docs/MIRROR.md");
    expect(about).not.toContain("relay.damus.io");
    expect(about).not.toContain("5 minutes");
    const filters = await (await SELF.fetch(`${O}/docs/relay-filters`)).text();
    expect(filters).toContain("docs/MIRROR.md");
  });

  it("CSP and data-allowed include the primary relay, and SRI matches the public files", async () => {
    expect(LOCAL_RELAYS[0]).toBe(RELAY);
    expect(REPORT_RELAYS[0]).toBe(RELAY);
    expect(APP_RELAYS[0]).toBe(RELAY);
    expect(await sri(stallJs)).toBe(STALL_JS_SRI);
    expect(await sri(offerJs)).toBe(OFFER_JS_SRI);
    for (const path of ["/local", "/local/offer", "/report", "/app"]) {
      const r = await SELF.fetch(`${O}${path}`);
      const csp = r.headers.get("Content-Security-Policy") ?? "";
      const html = await r.text();
      expect(csp, path).toContain("default-src 'none'");
      expect(csp, path).toContain("script-src 'self'");
      expect(csp, path).toContain("frame-ancestors 'none'");
      expect(csp, path).toContain("object-src 'none'");
      expect(csp, path).toContain(`connect-src 'self'`);
      expect(csp, path).toContain(RELAY);
      expect(html, path).toContain(`data-allowed="`);
      expect(html, path).toContain(RELAY);
    }
    const local = await (await SELF.fetch(`${O}/local`)).text();
    const offer = await (await SELF.fetch(`${O}/local/offer`)).text();
    for (const html of [local, offer]) {
      expect(html.indexOf("/vendor/nostr-tools-2.17.0.bundle.js")).toBeLessThan(html.indexOf("/km-offer.js"));
      expect(html).toContain(`integrity="${OFFER_JS_SRI}"`);
      expect(html).toContain('name="mirror" checked');
      expect(html).toContain('value="wss://relay.klickymart.com" checked');
    }
    expect(local.indexOf("/vendor/nostr-tools-2.17.0.bundle.js")).toBeLessThan(local.indexOf("/km-stall.js"));
    expect(local).toContain(`integrity="${STALL_JS_SRI}"`);
  });
});
