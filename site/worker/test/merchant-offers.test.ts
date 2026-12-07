/** GO-KM-STEP6-MERCHANT-SELF-UPDATES: tests for domain-hosted signed /.well-known/klickymart-offers.json + router wiring. */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nostrEventId } from "../src/nostr-verify";
import { NOSTR_KIND_OFFER } from "../src/nostr-kinds";
import {
  MERCHANT_OFFERS_KV_PREFIX,
  MERCHANT_OFFERS_SCHEMA,
  MERCHANT_OFFER_LIMITS,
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
    kind: NOSTR_KIND_OFFER,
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

    // Tampered price after signing -> hash_mismatch
    const tampered = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { tamperPrice: 1 }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe("hash_mismatch");

    // Sub-penny price (< 0.01) rejected
    const tinyPrice = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Dust", price: 1e-7, currency: "USD", url: "https://roastco.com/p" }], ownerKey),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(tinyPrice.ok).toBe(false);
    if (!tinyPrice.ok) expect(tinyPrice.code).toBe("bad_offer");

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

    // Future (>600s) and stale (>90d) timestamps refused
    const future = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { created_at: NOW_S + 3600 }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(future.ok).toBe(false);
    if (!future.ok) expect(future.code).toBe("bad_time");

    const stale = verifyMerchantOffersManifest(
      buildSignedManifest("roastco.com", [{ name: "Beans", price: 15, currency: "USD", url: "https://roastco.com/p" }], ownerKey, { created_at: NOW_S - MERCHANT_OFFER_LIMITS.maxAgeS - 60 }),
      "roastco.com",
      new Set([ownerKey.pubkey]),
      NOW_MS,
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("stale_event");
  });

  it("matches Python canonical_offers_payload_hash byte-for-byte across integer, float, penny, and large prices", () => {
    const h = canonicalOffersPayloadHash({
      schema: "klickymart-offers/1",
      domain: "roastco.com",
      updated_at: "2026-12-06T12:00:00Z",
      offers: [
        { url: "https://roastco.com/p/1", price: 15, name: "Int Price", currency: "USD" },
        { url: "https://roastco.com/p/2", price: 15.5, name: "Half Price", currency: "USD" },
        { url: "https://roastco.com/p/3", price: 0.01, name: "Penny Price", currency: "USD" },
        { url: "https://roastco.com/p/4", price: 1234.56, name: "Large Price", currency: "USD" },
      ],
    });
    expect(h).toBe("f317423a1719f7e4f5435603954b862b82d010e4e54b0febfd99d721825e33fd"); // secret-scan: allow (test vector sha256)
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

  it("production router serves verified KV merchant-signed offers for active D1 claims and falls back immediately on revocation", async () => {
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
    const testEnv = { ...env, KM_EDGE_CACHE: "0" } as never;
    try {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO store_claims (domain, pubkey, method, status, txt, event_id, claimed_at, checked_at) VALUES (?, ?, 'dns', 'active', ?, ?, ?, ?)",
      )
        .bind("bose.com", boseKey.pubkey, "klickymart-verify=test", "e".repeat(64), NOW_S, NOW_S)
        .run();
      await env.KV.put(kvKey, manifest);

      // 1. Live /offers serves the merchant-signed override with explicit badge
      const r1 = await handleRequest(new Request("https://klickymart.com/offers?domain=bose.com"), testEnv);
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as { items: Array<Record<string, unknown>> };
      expect(j1.items.length).toBe(1);
      expect(j1.items[0]!.name).toBe("Merchant-Signed QuietComfort Studio Headphones");
      expect(j1.items[0]!.source).toBe("merchant-signed");
      expect(j1.items[0]!.source_label).toBe("Merchant-signed (domain claimed)");
      expect(j1.items[0]!.signed_by).toBe(boseKey.pubkey);

      // 2. Live /landed HTML renders the Merchant-signed badge
      const h1 = await (
        await handleRequest(
          new Request("https://klickymart.com/landed?city=new-york&q=quietcomfort&format=html", { headers: { accept: "text/html" } }),
          testEnv,
        )
      ).text();
      expect(h1).toContain("Merchant-signed (domain claimed)");
      expect(h1).toContain("Merchant-Signed QuietComfort Studio Headphones");

      // 3. Revoke the claim in D1 -> router immediately falls back to crawled Bose offers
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
});
