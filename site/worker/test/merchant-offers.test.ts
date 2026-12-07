/** GO-KM-STEP6-MERCHANT-SELF-UPDATES: tests for domain-hosted signed /.well-known/klickymart-offers.json + router wiring. */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nostrEventId } from "../src/nostr-verify";
import { NOSTR_KIND_MERCHANT_OFFERS, NOSTR_KIND_OFFER } from "../src/nostr-kinds";
import {
  MERCHANT_OFFERS_KV_PREFIX,
  MERCHANT_OFFERS_SCHEMA,
  MERCHANT_OFFER_LIMITS,
  applyMerchantOfferOverrides,
  canonicalOffersPayloadHash,
  loadActiveClaimsByDomain,
  mergeMerchantOffers,
  verifyMerchantOffersManifest,
  type MerchantOfferInput,
} from "../src/merchant-offers";
import { findOffers, type Offer } from "../src/offers";
import { rowsToSnapshot } from "../src/index-mem";
import { normalize } from "../src/normalize";
import { renderLandedGoods } from "../src/render/pages";
import { handleRequest } from "../src/router";

const NOW_MS = Date.now();
const NOW_S = Math.floor(NOW_MS / 1000);

function makeKey(seedByte: number) {
  const sk = new Uint8Array(32).fill(seedByte);
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  return { sk, pubkey };
}

function buildSignedManifest(
  domain: string,
  offers: MerchantOfferInput[],
  key: { sk: Uint8Array; pubkey: string },
  overrides: {
    schema?: string;
    domainInManifest?: string;
    updated_at?: string;
    created_at?: number;
    tags?: string[][];
    tamperPrice?: number;
    kind?: number;
  } = {},
) {
  const base = {
    schema: overrides.schema ?? MERCHANT_OFFERS_SCHEMA,
    domain: overrides.domainInManifest ?? domain,
    updated_at: overrides.updated_at ?? new Date(NOW_MS - 60_000).toISOString(),
    offers,
  };
  const hash = canonicalOffersPayloadHash(base);
  const evBase = {
    pubkey: key.pubkey,
    created_at: overrides.created_at ?? NOW_S - 60,
    kind: overrides.kind ?? NOSTR_KIND_MERCHANT_OFFERS,
    tags: overrides.tags ?? [
      ["d", `klickymart-offers:${domain}`],
      ["r", domain],
      ["sha256", hash],
    ],
    content: "",
  };
  const id = nostrEventId(evBase);
  const sig = bytesToHex(secp.schnorr.sign(hexToBytes(id), key.sk));
  const finalOffers = overrides.tamperPrice !== undefined
    ? offers.map((o, i) => (i === 0 ? { ...o, price: overrides.tamperPrice! } : o))
    : offers;
  return JSON.stringify({ ...base, offers: finalOffers, event: { ...evBase, id, sig } });
}

function makeSnap() {
  const mkRow = (d: string, co: number, ag: string) => {
    const r = normalize(
      {
        v: "0.5-draft",
        d,
        name: d,
        status: "crawled",
        ag,
        co,
        btc: 2,
        guest: true,
        pay: ["card", "ln"],
        tos: "ok",
        ts: NOW_S,
      },
      "test",
      NOW_S,
    );
    if (!r.ok) throw new Error(r.reason);
    return r.row;
  };
  return rowsToSnapshot(
    [
      mkRow("roastco.com", 4, "open"),
      mkRow("otherbean.com", 4, "open"),
      mkRow("blockedroast.com", 0, "blocked"),
    ],
    "test-v1",
    "test",
  );
}

describe("GO-KM-STEP6 merchant-signed /.well-known/klickymart-offers.json", () => {
  const ownerKey = makeKey(11);
  const attackerKeys = Array.from({ length: 10 }, (_, i) => makeKey(20 + i));

  it("verifies a valid manifest from an active claimed key and overrides only that domain with zero rank lift", () => {
    const raw = buildSignedManifest(
      "roastco.com",
      [
        {
          sku: "ESP-12",
          name: "House Espresso 12oz",
          brand: "RoastCo",
          price: 15.5,
          currency: "USD",
          stock: "in",
          condition: "new",
          url: "https://shop.roastco.com/products/house-espresso",
        },
      ],
      ownerKey,
    );
    const res = verifyMerchantOffersManifest(raw, "roastco.com", new Set([ownerKey.pubkey]), NOW_MS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.offers.length).toBe(1);
    expect(res.offers[0]!.me).toBe("merchant-signed");
    expect(res.offers[0]!.src).toBe("https://roastco.com/.well-known/klickymart-offers.json");
    expect(res.offers[0]!.signed_by).toBe(ownerKey.pubkey);

    const crawled: Offer[] = [
      { d: "roastco.com", n: "Old Crawled Espresso", b: "RoastCo", p: 19, c: "USD", st: "in", u: "https://roastco.com/old", me: "jsonld", src: "https://roastco.com/old", t: "2026-10-30T00:00:00Z" },
      { d: "otherbean.com", n: "Other Espresso", b: "Other", p: 14, c: "USD", st: "in", u: "https://otherbean.com/p", me: "jsonld", src: "https://otherbean.com/p", t: "2026-10-30T00:00:00Z" },
    ];
    const merged = mergeMerchantOffers(
      crawled,
      new Map([["roastco.com", res.offers]]),
      new Map([["roastco.com", new Set([ownerKey.pubkey])]]),
    );
    expect(merged.map((o) => o.n).sort()).toEqual(["House Espresso 12oz", "Other Espresso"]);
    const out = findOffers(merged, makeSnap(), "https://klickymart.com", { q: "espresso" });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const msRow = out.body.items.find((x) => x.domain === "roastco.com") as Record<string, unknown>;
    expect(msRow.source).toBe("merchant-signed");
    expect(msRow.source_label).toBe("Merchant-signed (domain claimed)");
    expect(msRow.signed_by).toBe(ownerKey.pubkey);
    expect(out.body.items[0]!.domain).toBe("otherbean.com");
    expect(out.body.items[1]!.domain).toBe("roastco.com");
  });

  it("blocks 10-key Sybil attack and falls back immediately when a claim is revoked", () => {
    for (const k of attackerKeys) {
      const raw = buildSignedManifest(
        "roastco.com",
        [{ name: "Fake Cheap Espresso", price: 1, currency: "USD", url: "https://roastco.com/fake" }],
        k,
      );
      const res = verifyMerchantOffersManifest(raw, "roastco.com", new Set([ownerKey.pubkey]), NOW_MS);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("claim_required");
    }

    const valid = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Merchant Price", price: 12, currency: "USD", url: "https://roastco.com/p" }], ownerKey),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    const crawled: Offer[] = [
      { d: "roastco.com", n: "Crawled Fallback", p: 18, c: "USD", st: "in", u: "https://roastco.com/c", me: "jsonld", src: "https://roastco.com/c", t: "2026-10-30T00:00:00Z" },
    ];
    const afterRevoke = mergeMerchantOffers(crawled, new Map([["roastco.com", valid.offers]]), new Map());
    expect(afterRevoke.map((o) => o.n)).toEqual(["Crawled Fallback"]);
  });

  it("rejects off-domain, credentials, IP/private URLs, tampered prices, stale/future timestamps, and size/count/price caps", () => {
    // Off-domain, plain http, credentials, IP literal, and private hosts all rejected
    const badUrls = [
      "https://affiliate.evil.com/roastco",
      "http://roastco.com/p",
      "https://user:pass@roastco.com/p",
      "https://1.2.3.4/p",
      "https://localhost/p",
      "https://127.0.0.1/p",
      "https://192.168.1.10/p",
    ];
    for (const badUrl of badUrls) {
      const r = verifyMerchantOffersManifest(
        buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: badUrl }], ownerKey),
        "roastco.com",
        new Set([ownerKey.pubkey]),
        NOW_MS,
      );
      expect(r.ok, `URL ${badUrl} must be rejected`).toBe(false);
      if (!r.ok) expect(r.code).toBe("off_domain_url");
    }

    // Wrong kind (30421 stall-offer kind instead of 30423 merchant-offers kind) -> rejected
    const wrongKind = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { kind: NOSTR_KIND_OFFER }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(wrongKind.ok).toBe(false);
    if (!wrongKind.ok) expect(wrongKind.code).toBe("bad_signature");

    // Tampered price after signing -> hash_mismatch
    const tampered = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { tamperPrice: 1 }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe("hash_mismatch");

    // Positive finite prices including 2.675 and 1e-7 are accepted; <= 0 rejected
    for (const okPrice of [2.675, 1e-7]) {
      const okRes = verifyMerchantOffersManifest(
        buildSignedManifest("roastco.com", [{ name: "Valid", price: okPrice, currency: "USD", url: "https://roastco.com/p" }], ownerKey),
        "roastco.com",
        new Set([ownerKey.pubkey]),
        NOW_MS,
      );
      expect(okRes.ok, `price ${okPrice} must be accepted`).toBe(true);
      if (okRes.ok) expect(okRes.offers[0]!.p).toBe(okPrice);
    }
    for (const badPrice of [0, -5]) {
      const badRes = verifyMerchantOffersManifest(
        buildSignedManifest("roastco.com", [{ name: "Invalid", price: badPrice, currency: "USD", url: "https://roastco.com/p" }], ownerKey),
        "roastco.com",
        new Set([ownerKey.pubkey]),
        NOW_MS,
      );
      expect(badRes.ok).toBe(false);
      if (!badRes.ok) expect(badRes.code).toBe("bad_offer");
    }

    // Over 500 offers cap
    const tooManyList: MerchantOfferInput[] = Array.from({ length: MERCHANT_OFFER_LIMITS.maxOffers + 1 }, (_, i) => ({
      name: `Item ${i}`,
      price: 10,
      currency: "USD",
      url: `https://roastco.com/p/${i}`,
    }));
    const tooMany = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", tooManyList, ownerKey),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.code).toBe("too_many_offers");

    // Over 512 KiB byte cap
    const huge = " ".repeat(MERCHANT_OFFER_LIMITS.maxBytes + 10);
    const tooBig = verifyMerchantOffersManifest(huge, "roastco.com", new Set([ownerKey.pubkey]), NOW_MS);
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.code).toBe("too_large");

    // Exact timestamp boundaries: +600s and -90d accepted; +601s and -90d-1s refused
    const atFutureEdge = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { created_at: NOW_S + MERCHANT_OFFER_LIMITS.maxSkewFutureS }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(atFutureEdge.ok).toBe(true);

    const pastFutureEdge = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { created_at: NOW_S + MERCHANT_OFFER_LIMITS.maxSkewFutureS + 1 }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(pastFutureEdge.ok).toBe(false);
    if (!pastFutureEdge.ok) expect(pastFutureEdge.code).toBe("bad_time");

    const atStaleEdge = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { created_at: NOW_S - MERCHANT_OFFER_LIMITS.maxAgeS }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(atStaleEdge.ok).toBe(true);

    const pastStaleEdge = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { created_at: NOW_S - MERCHANT_OFFER_LIMITS.maxAgeS - 1 }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(pastStaleEdge.ok).toBe(false);
    if (!pastStaleEdge.ok) expect(pastStaleEdge.code).toBe("stale_event");
  });

  it("matches Python canonical_offers_payload_hash byte-for-byte across RFC 8785 numbers including 2.675 and 1e-7", () => {
    const h = canonicalOffersPayloadHash({
      schema: "klickymart-offers/1",
      domain: "roastco.com",
      updated_at: "2026-12-06T00:00:00Z",
      offers: [
        { url: "https://roastco.com/p/1", price: 15, name: "Whole", currency: "USD" },
        { url: "https://roastco.com/p/2", price: 15.5, name: "Half", currency: "USD" },
        { url: "https://roastco.com/p/3", price: 2.675, name: "HalfEvenTrap", currency: "USD" },
        { url: "https://roastco.com/p/4", price: 2.685, name: "HalfOddTrap", currency: "USD" },
        { url: "https://roastco.com/p/5", price: 0.01, name: "Penny", currency: "USD" },
        { url: "https://roastco.com/p/6", price: 1e-5, name: "Micro5", currency: "USD" },
        { url: "https://roastco.com/p/7", price: 1e-7, name: "Micro7", currency: "USD" },
        { url: "https://roastco.com/p/8", price: 1234.56, name: "Large", currency: "USD" },
      ],
    });
    expect(h).toBe("119b26699a80d30abf8064a9865a56ba64d155ba53d00f8a6e0d7426c027f912"); // secret-scan: allow (test vector sha256)

    // RFC 8785 section 3.2.3 UTF-16 code-unit key order (emoji surrogate pair sorts before U+E000)
    const hUtf16 = canonicalOffersPayloadHash({
      schema: "klickymart-offers/1",
      domain: "roastco.com",
      updated_at: "2026-12-06T00:00:00Z",
      offers: [
        {
          name: "UnicodeKeyOrder",
          price: 2.675,
          currency: "USD",
          url: "https://roastco.com/p/u",
          "": "pua",
          "😀": "emoji",
        } as MerchantOfferInput,
      ],
    });
    expect(hUtf16).toBe("a2d39468f0c6c5b889a7c0c826face54f8004ad2b391b2e62462bffb242061d7"); // secret-scan: allow (test vector sha256)
  });

  it("renders an explicit Merchant-signed (domain claimed) badge on /landed HTML cards", () => {
    const html = renderLandedGoods(
      "https://klickymart.com",
      { previewData: false, siteTip: null, landscapeReach: 0, landscapeBtc: 0 },
      {
        ok: true,
        body: {
          query: { q: "espresso" },
          zip: null,
          city: "new-york",
          city_label: "New York",
          items: [
            {
              source: "merchant-signed",
              method: "merchant-signed",
              name: "House Espresso 12oz",
              domain: "roastco.com",
              price: 15.5,
              currency: "USD",
              checked_at: "2026-12-06T11:30:00Z",
              url: "https://roastco.com/products/house-espresso",
              store: { domain: "roastco.com", guest: true, pay: ["card", "ln"] },
            },
          ],
        },
      },
      { version: "test", tsMin: 0, tsMax: 0 },
    );
    expect(html).toContain("Merchant-signed (domain claimed)");
    expect(html).not.toContain("Observed by KlickyMart");
    expect(html).not.toContain("Live Shopify Catalog (uncached");
  });

  it("never lifts a checkout-blocked merchant-signed store above an open crawled store and fails closed when DB is absent", async () => {
    expect((await loadActiveClaimsByDomain(undefined)).size).toBe(0);
    const blockedKey = makeKey(77);
    const raw = buildSignedManifest(
      "blockedroast.com",
      [{ name: "Cheap Espresso", price: 5, currency: "USD", stock: "in", url: "https://blockedroast.com/p/esp" }],
      blockedKey,
    );
    const verified = verifyMerchantOffersManifest(raw, "blockedroast.com", new Set([blockedKey.pubkey]), NOW_MS);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    const crawled: Offer[] = [
      { d: "otherbean.com", n: "Open Espresso", p: 20, c: "USD", st: "in", u: "https://otherbean.com/p", me: "jsonld", src: "https://otherbean.com/p", t: "2026-10-30T00:00:00Z" },
    ];
    const merged = mergeMerchantOffers(
      crawled,
      new Map([["blockedroast.com", verified.offers]]),
      new Map([["blockedroast.com", new Set([blockedKey.pubkey.toUpperCase()])]]),
    );
    const out = findOffers(merged, makeSnap(), "https://klickymart.com", { q: "espresso" });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.body.items[0]!.domain).toBe("otherbean.com");
    expect(out.body.items[1]!.domain).toBe("blockedroast.com");
  });

  it("production router ingests/deletes via /_ingest/merchant-offers, serves verified overrides, and falls back on delete or D1 revocation", async () => {
    const boseKey = makeKey(88);
    const kvKey = `${MERCHANT_OFFERS_KV_PREFIX}bose.com`;
    const manifest = buildSignedManifest(
      "bose.com",
      [
        {
          sku: "QC-MERCHANT-1",
          name: "Merchant-Signed QuietComfort Studio Headphones",
          brand: "Bose",
          price: 279,
          currency: "USD",
          stock: "in",
          condition: "new",
          url: "https://bose.com/p/qc-studio",
        },
      ],
      boseKey,
    );
    const ingestToken = "test-merchant-offers-token";
    const envNoToken = { ...env, KM_EDGE_CACHE: "0", INGEST_TOKEN: undefined } as never;
    const testEnv = { ...env, KM_EDGE_CACHE: "0", INGEST_TOKEN: ingestToken } as never;
    const postIngest = (body: unknown, token?: string, targetEnv = testEnv) =>
      handleRequest(
        new Request("https://klickymart.com/_ingest/merchant-offers", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        }),
        targetEnv,
      );

    try {
      // 0. Disabled without INGEST_TOKEN (404) & unauthorized with bad token (401)
      expect((await postIngest({ action: "put", domain: "bose.com", manifest }, ingestToken, envNoToken)).status).toBe(404);
      expect((await postIngest({ action: "put", domain: "bose.com", manifest }, "wrong-token")).status).toBe(401);

      // 1. Unclaimed domain rejected on ingest (422) and KV stays empty
      const rUnclaimed = await postIngest({ action: "put", domain: "bose.com", manifest }, ingestToken);
      expect(rUnclaimed.status).toBe(422);
      expect(await env.KV.get(kvKey)).toBeNull();

      // 2. Activate D1 claim -> POST action=put succeeds (200) and stores verified manifest in KV
      await env.DB.prepare(
        "INSERT OR REPLACE INTO store_claims (domain, pubkey, method, status, txt, event_id, claimed_at, checked_at) VALUES (?, ?, 'dns', 'active', ?, ?, ?, ?)",
      )
        .bind("bose.com", boseKey.pubkey, "klickymart-verify=test", "e".repeat(64), NOW_S, NOW_S)
        .run();

      const rPut = await postIngest({ action: "put", domain: "bose.com", manifest }, ingestToken);
      expect(rPut.status).toBe(200);
      const jPut = (await rPut.json()) as { ok: boolean; action: string; count: number };
      expect(jPut.ok).toBe(true);
      expect(jPut.action).toBe("stored");
      expect(jPut.count).toBe(1);

      // 3. Live /offers serves the merchant-signed override with explicit badge
      const r1 = await handleRequest(new Request("https://klickymart.com/offers?domain=bose.com"), testEnv);
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as { items: Array<Record<string, unknown>> };
      expect(j1.items.length).toBe(1);
      expect(j1.items[0]!.name).toBe("Merchant-Signed QuietComfort Studio Headphones");
      expect(j1.items[0]!.source).toBe("merchant-signed");
      expect(j1.items[0]!.source_label).toBe("Merchant-signed (domain claimed)");
      expect(j1.items[0]!.signed_by).toBe(boseKey.pubkey);

      // 4. Live /landed HTML renders the Merchant-signed badge
      const h1 = await (
        await handleRequest(
          new Request("https://klickymart.com/landed?city=new-york&q=quietcomfort&format=html", { headers: { accept: "text/html" } }),
          testEnv,
        )
      ).text();
      expect(h1).toContain("Merchant-signed (domain claimed)");
      expect(h1).toContain("Merchant-Signed QuietComfort Studio Headphones");

      // 5. Crawler 404/410 revocation via POST action=delete deletes KV -> immediate fallback to crawled Bose offers
      const rDel = await postIngest({ action: "delete", domain: "bose.com" }, ingestToken);
      expect(rDel.status).toBe(200);
      expect(await env.KV.get(kvKey)).toBeNull();
      const rAfterDel = await handleRequest(new Request("https://klickymart.com/offers?domain=bose.com"), testEnv);
      const jAfterDel = (await rAfterDel.json()) as { items: Array<Record<string, unknown>> };
      expect(jAfterDel.items.length).toBeGreaterThan(0);
      expect(jAfterDel.items.some((x) => x.source === "merchant-signed")).toBe(false);

      // 6. Re-ingest then revoke claim directly in D1 -> immediate fallback even while KV entry remains
      expect((await postIngest({ action: "put", domain: "bose.com", manifest }, ingestToken)).status).toBe(200);
      await env.DB.prepare("UPDATE store_claims SET status = 'revoked' WHERE domain = ? AND pubkey = ?")
        .bind("bose.com", boseKey.pubkey)
        .run();
      const r2 = await handleRequest(new Request("https://klickymart.com/offers?domain=bose.com"), testEnv);
      const j2 = (await r2.json()) as { items: Array<Record<string, unknown>> };
      expect(j2.items.length).toBeGreaterThan(0);
      expect(j2.items.some((x) => x.source === "merchant-signed")).toBe(false);
    } finally {
      await env.KV.delete(kvKey);
      await env.DB.prepare("DELETE FROM store_claims WHERE domain = ? AND pubkey = ?").bind("bose.com", boseKey.pubkey).run();
    }
  });

  it("paginates KV.list across >10 cursor pages without truncation and uses 0-list targeted reads when domain is scoped", async () => {
    const k1 = makeKey(91);
    const k12 = makeKey(92);
    const m1 = buildSignedManifest("pageone.com", [{ name: "Page One Coffee", price: 14, currency: "USD", url: "https://pageone.com/p/1" }], k1);
    const m12 = buildSignedManifest("pagetwelve.com", [{ name: "Page Twelve Coffee", price: 16, currency: "USD", url: "https://pagetwelve.com/p/12" }], k12);
    const store = new Map<string, string>([
      [`${MERCHANT_OFFERS_KV_PREFIX}pageone.com`, m1],
      [`${MERCHANT_OFFERS_KV_PREFIX}pagetwelve.com`, m12],
    ]);

    let listCalls = 0;
    const getKeys: string[] = [];
    const mockKv = {
      async list(opts?: { cursor?: string }) {
        listCalls++;
        const pageNum = opts?.cursor ? Number(opts.cursor.replace("page-", "")) : 1;
        if (pageNum === 1) {
          return { keys: [{ name: `${MERCHANT_OFFERS_KV_PREFIX}pageone.com` }], list_complete: false, cursor: "page-2" };
        }
        if (pageNum < 12) {
          return { keys: [{ name: `${MERCHANT_OFFERS_KV_PREFIX}mid${pageNum}.com` }], list_complete: false, cursor: `page-${pageNum + 1}` };
        }
        return { keys: [{ name: `${MERCHANT_OFFERS_KV_PREFIX}pagetwelve.com` }], list_complete: true };
      },
      async get(key: string) {
        getKeys.push(key);
        return store.get(key) ?? null;
      },
    } as unknown as KVNamespace;

    const d1BoundDomains: string[][] = [];
    const mockDb = {
      prepare() {
        return {
          bind(...vals: string[]) {
            d1BoundDomains.push(vals);
            return {
              async all() {
                const rows = [];
                if (vals.includes("pageone.com")) rows.push({ domain: "pageone.com", pubkey: k1.pubkey });
                if (vals.includes("pagetwelve.com")) rows.push({ domain: "pagetwelve.com", pubkey: k12.pubkey });
                return { results: rows };
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    // 1. Broad lookup traverses all 12 KV cursor pages with zero truncation and fetches KV only for active claimed domains
    const broad = await applyMerchantOfferOverrides([], { DB: mockDb, KV: mockKv }, { nowMs: NOW_MS });
    expect(listCalls).toBe(12);
    expect(broad.map((o) => o.d).sort()).toEqual(["pageone.com", "pagetwelve.com"]);
    expect(d1BoundDomains.length).toBe(1);
    expect(getKeys.sort()).toEqual([`${MERCHANT_OFFERS_KV_PREFIX}pageone.com`, `${MERCHANT_OFFERS_KV_PREFIX}pagetwelve.com`]);

    // 2. Domain-scoped lookup bypasses KV.list (0 list calls) and reads ONLY pagetwelve.com from KV & D1
    listCalls = 0;
    getKeys.length = 0;
    d1BoundDomains.length = 0;
    const scoped = await applyMerchantOfferOverrides([], { DB: mockDb, KV: mockKv }, { domain: "pagetwelve.com", nowMs: NOW_MS });
    expect(listCalls).toBe(0);
    expect(getKeys).toEqual([`${MERCHANT_OFFERS_KV_PREFIX}pagetwelve.com`]);
    expect(d1BoundDomains).toEqual([["pagetwelve.com"]]);
    expect(scoped.map((o) => o.d)).toEqual(["pagetwelve.com"]);

    // 3. Domain-scoped lookup for a domain with no KV manifest does 0 KV.list and 0 D1 reads
    listCalls = 0;
    getKeys.length = 0;
    d1BoundDomains.length = 0;
    const miss = await applyMerchantOfferOverrides([], { DB: mockDb, KV: mockKv }, { domain: "unclaimed.com", nowMs: NOW_MS });
    expect(listCalls).toBe(0);
    expect(getKeys).toEqual([`${MERCHANT_OFFERS_KV_PREFIX}unclaimed.com`]);
    expect(d1BoundDomains.length).toBe(0);
    expect(miss).toEqual([]);
  });
});
