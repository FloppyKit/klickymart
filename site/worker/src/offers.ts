import { deliveredField, withPolicy } from "./delivered";
import type { ShipPolicy } from "./landed";
import { DEFAULT_TRUST, tierRank, type TrustField } from "./trust-tier";
import { storeFacts, deriveVerdict } from "./explain";
import { storeCard, landedForProduct, hostOf, findRow } from "./store-card";
/** GO D1: product offers observed by KlickyBot (deterministic: schema.org JSON-LD and Shopify /products.json only).
 * Shopify catalog (UCP) results are never stored: its usage guidelines forbid caching, so /offers can add them live (live=1). */
import type { Snapshot } from "./index-mem";
import { parseRaw } from "./records-api";
import { landedFor, type LandedOpts } from "./landed";
import { productTypes } from "./product-quality";
/** Landed options for a product: gift-card tax policy, and digital delivery for stores that only sell digital gift cards. */
export function landedOptsFor(title: string, raw: Record<string, unknown>): LandedOpts {
  const giftCard = productTypes(title).includes("gift-card");
  const cats = [...((raw.category as string[] | undefined) ?? []), ...((raw.sub as string[] | undefined) ?? [])];
  const digital = giftCard && cats.includes("gift-cards") && !/\b(physical|plastic|mailed|by mail)\b/i.test(title);
  return { giftCard, digital, title };
}
/** One shipping status per row: the landed block's shipping when a ZIP was given, else the offer's own observation. */
export function rowShipping(landed: Record<string, any> | undefined, sh: Offer["sh"] | null | undefined) {
  if (landed?.shipping) return landed.shipping;
  return sh ? { usd: sh.usd, label: "observed", source: { method: sh.me ?? "jsonld-shippingDetails", src: sh.src ?? null, note: sh.note ?? null } } : { usd: null, label: "unknown", note: "give zip= for shipping from the store's policy" };
}

export interface Offer { d: string; n: string; b?: string | null; g?: string | null; m?: string | null; s?: string | null; p: number; c: string; st?: string | null; cd?: string | null; sl?: string | null; u: string; me: string; src: string; t: string; signed_by?: string | null; sh?: import("./landed").OfferShip | null; dn?: { face_usd: number; range?: (number | null)[]; count?: number | null; fee?: number | null; fee_pct?: number | null; price_usd?: number | null; fee_src?: string; fee_checked_at?: string; note?: string } | null }
let parsedFrom: string | null = null; let parsed: Offer[] = [];
export function parseOffers(ndjson: string): Offer[] {
  if (parsedFrom === ndjson) return parsed;
  parsed = ndjson.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Offer); parsedFrom = ndjson; return parsed;
}
import { queryTokens, offerTokens, coverage } from "./search-terms";
const normGtin = (g: string) => g.replace(/\D/g, "").replace(/^0+/, "");

export interface OfferQuery { gtin?: string; mpn?: string; q?: string; zip?: string | null; domain?: string; in_stock?: boolean; max_price?: number; limit?: number; condition?: string; type?: string; brand_strict?: boolean }
/** M4 S4: `tiers` (only when KM_TRUST_LABELS is on) adds a `trust` field to every row and lifts established stores within
 * the same checkout-blocked group. It never removes a row. Tips/amounts are not inputs anywhere in this function. */
export function findOffers(offers: Offer[], snap: Snapshot, origin: string, qy: OfferQuery, tiers: Map<string, TrustField> | null = null, policies: Map<string, ShipPolicy> | null = null) {
  const limit = Math.min(Math.max(qy.limit ?? 20, 1), 100);
  const g = qy.gtin ? normGtin(qy.gtin) : null;
  const m = qy.mpn ? qy.mpn.toLowerCase().replace(/[^a-z0-9]/g, "") : null;
  // Customer audit 2026-10-31 (Penny): type= alone (e.g. type=earbuds) searches by that product type.
  const qt = qy.q ? queryTokens(qy.q) : qy.type ? queryTokens(qy.type) : [];
  if (!g && !m && !qt.length && !qy.domain) return { ok: false as const, message: "give gtin, mpn, q, type or domain" };
  const exact = new Map(snap.rows.map((r) => [r.d, r]));
  const rows = { get: (d: string) => exact.get(d) ?? findRow(snap, d) ?? undefined };
  const scored: { o: Offer; conf: number; how: string }[] = [];
  for (const o of offers) {
    if (qy.domain && o.d !== qy.domain && o.d !== qy.domain.replace(/^www\./, "")) continue;
    let conf = 0, how = "";
    if (g && o.g && normGtin(o.g) === g) { conf = 1; how = "gtin"; }
    else if (m && o.m && o.m.toLowerCase().replace(/[^a-z0-9]/g, "") === m) { conf = 0.95; how = "mpn"; }
    else if (qt.length) {
      const hit = coverage(qt, offerTokens(o.n, o.b));
      if (hit === qt.length) { conf = 0.8; how = "name-all-words"; } else if (hit / qt.length >= 0.6 && qt.length >= 3) { conf = 0.5; how = "name-most-words"; }
    } else if (qy.domain && !g && !m) { conf = 0.1; how = "domain"; }
    if (!conf) continue;
    if (qy.in_stock && o.st !== "in") continue;
    if (qy.max_price !== undefined && (o.dn?.price_usd ?? o.p) > qy.max_price) continue; // what the buyer pays (gift cards: price_with_fee when known)
    scored.push({ o, conf, how });
  }
  const zip = qy.zip ?? null;
  // R11-001 / K12-101: offers from checkout-blocked stores rank after every usable store, whatever the match confidence.
  const blockedMemo = new Map<string, number>();
  const isBlocked = (d: string) => { let v = blockedMemo.get(d); if (v === undefined) { const r = rows.get(d); v = r && deriveVerdict(r, parseRaw(r.raw_json)).verdict === "checkout-blocked" ? 1 : 0; blockedMemo.set(d, v); } return v; };
  const trustOf = (d: string) => tiers?.get(d) ?? tiers?.get(d.replace(/^www\./, ""));
  const rank = (x: { o: Offer; conf: number }) => [isBlocked(x.o.d), ...(tiers ? [tierRank(trustOf(x.o.d))] : []), -(x.conf), x.o.st === "in" ? 0 : x.o.st ? 2 : 1, -(rows.get(x.o.d)?.co ?? -1), x.o.p];
  scored.sort((a, b) => { const ra = rank(a), rb = rank(b); for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! - rb[i]!; return 0; });
  const items = scored.slice(0, limit).map(({ o, conf, how }) => {
    const row = rows.get(o.d);
    const raw = withPolicy(row ? parseRaw(row.raw_json) : {}, o.d, policies); // M4 S5: observed policy only when the record has none
    const pay = o.dn?.price_usd ?? o.p; // what the buyer pays (gift-card fee included when observed)
    const landed = zip && o.c === "USD" ? landedFor(raw, zip, pay, o.sh ?? null, landedOptsFor(o.n, raw)) : undefined;
    return {
      domain: o.d, name: o.n, brand: o.b ?? null, gtin: o.g ?? null, mpn: o.m ?? null, sku: o.s ?? null,
      price: o.dn?.price_usd ?? o.p, currency: o.c, stock: o.st ?? null, condition: o.cd ?? null, seller: o.sl ?? null, url: o.u,
      method: o.me, src: o.src, checked_at: o.t, match: { how, conf },
      ...(o.me === "merchant-signed" ? { source: "merchant-signed", source_label: "Merchant-signed (domain claimed)", signed_by: o.signed_by ?? null } : {}),
      ...(tiers ? { trust: trustOf(o.d) ?? DEFAULT_TRUST(Math.floor(Date.now() / 1000)) } : {}),
      ...(policies ? { delivered: deliveredField(landed, zip) } : {}),
      ...(o.dn ? { denomination: o.dn, ...giftCardPrice(o) } : {}),
      shipping: rowShipping(landed, o.sh),
      store: row ? { ...storeCard(snap, row.d, origin), checkout_depth: storeFacts(row).co, record: `${origin}/records/${encodeURIComponent(row.d)}`, ...(row.d !== o.d ? { matched_via: `${o.d} -> ${row.d} (same registrable domain)` } : {}) } : null,
      ...(landed ? { landed } : {}),
    };
  });
  return { ok: true as const, body: { query: qy, count: items.length, total: scored.length, items,
    max_price_applies_to: "the price the buyer pays (gift cards: price_with_fee when the fee is known, else face value)",
    note: "Offers are KlickyBot's own observations from the store's public product data (JSON-LD or Shopify JSON) at checked_at; prices change, so confirm on the store page. Unknown fields are null, which means not observed." } };
}

/** Gift cards: one clear set of price fields. `price` is what the buyer pays: price_with_fee when the store shows a fee,
 * else face value with the fee marked unknown (never assumed 0). */
const GIFT_CARD_BRAND: Record<string, string> = { "amazon_com-usa": "amazon.com", "apple-usa": "apple.com", "doordash-usa": "doordash.com", "target-usa": "target.com", "uber-usa": "uber.com" };
export function giftCardPrice(o: Offer) {
  const dn = o.dn!; const known = dn.price_usd != null;
  const brand = o.m ? GIFT_CARD_BRAND[o.m] : undefined;
  return {
    ...(brand ? { btc_route_for: { domain: brand, route: "indirect", note: `a way to pay ${brand} with bitcoin: buy this gift card with BTC/Lightning, then pay ${brand} with the card (${brand}'s own checkout does not take bitcoin). Also listed in ${brand}'s btc_indirect on /check.` } } : {}),
    face_value: o.p, price_with_fee: known ? dn.price_usd! : null, fee: known ? (dn.fee ?? Math.round((dn.price_usd! - o.p) * 100) / 100) : null,
    fee_status: known ? "shown on the store's product page" : "unknown: the product page shows no fee for this card (not assumed to be $0)",
    price_basis: known ? "price = price_with_fee (face value + the store's fee)" : "price = face value; the fee is unknown",
    btc_fee: null, btc_fee_note: "a separate fee for paying with bitcoin or Lightning is not published on the product page: unknown, not zero. Network or routing fees are set by your wallet.",
    fee_src: dn.fee_src ?? null, fee_checked_at: dn.fee_checked_at ?? null,
  };
}

type LiveVariant = { url?: string; title?: string; price?: { amount?: number; currency?: string }; availability?: { available?: boolean } };
type LiveProduct = { id?: string; title?: string; variants?: LiveVariant[] };
/** Normalize live Shopify Catalog products into product results with store facts, then apply our filters AFTER fetching
 * (the catalog ignores max_price/in_stock). Nothing here is stored. */
export function liveItems(products: LiveProduct[], snap: Snapshot, origin: string, qy: OfferQuery, tiers: Map<string, TrustField> | null = null, policies: Map<string, ShipPolicy> | null = null) {
  const applied: string[] = []; let dropped = 0;
  const out: Record<string, unknown>[] = [];
  for (const p of products) {
    const vs = (p.variants ?? []).filter((v) => v.price?.amount != null);
    if (!vs.length) continue;
    const pool = qy.in_stock ? vs.filter((v) => v.availability?.available) : vs;
    const v = [...(pool.length ? pool : vs)].sort((a, b) => a.price!.amount! - b.price!.amount!)[0]!;
    const price = v.price!.amount! / 100, cur = v.price!.currency ?? null, avail = v.availability?.available ?? null;
    if (qy.in_stock && avail !== true) { dropped++; continue; }
    if (qy.max_price !== undefined && (cur !== "USD" || price > qy.max_price)) { dropped++; continue; }
    const card = storeCard(snap, v.url ?? "", origin);
    out.push({
      source: "shopify-catalog-live", title: p.title || v.title || null, name: p.title || v.title || null, variant: v.title ?? null, price, currency: cur, stock: avail === true ? "in" : avail === false ? "out" : null,
      url: v.url ?? null, domain: hostOf(v.url), checked_at: new Date().toISOString(), store: card,
      ...(qy.zip && cur === "USD" ? { landed: landedForProduct(snap, v.url ?? "", qy.zip, price, null, p.title || v.title || "", policies) } : {}),
    });
    const last = out[out.length - 1]!; last.shipping = rowShipping(last.landed as Record<string, any> | undefined, null);
    if (policies) last.delivered = deliveredField(last.landed as Record<string, unknown> | undefined, qy.zip);
  }
  if (tiers) { // M4 S4: label every live row (unknown store = new-and-risky) and lift established ones; stable, nothing dropped
    const nowS = Math.floor(Date.now() / 1000);
    for (const r of out) r.trust = tiers.get(String(r.domain ?? "").replace(/^www\./, "")) ?? DEFAULT_TRUST(nowS);
    out.sort((a, b) => tierRank(a.trust as TrustField) - tierRank(b.trust as TrustField));
  }
  if (qy.max_price !== undefined) applied.push(`max_price<=${qy.max_price} USD`);
  if (qy.in_stock) applied.push("in_stock");
  return { items: out, filters_applied_after_fetch: applied, dropped_by_filters: dropped,
    note: applied.length ? `Shopify Catalog does not apply ${applied.join(" and ")}; KlickyMart filtered the live results after fetching (dropped ${dropped}).` : null };
}
