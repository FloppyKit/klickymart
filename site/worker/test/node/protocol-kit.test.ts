/** GO-KM-PHASE1-PROTOCOL-KIT: zero-Cloudflare Node tests for packages/protocol (schemas, golden vectors, Sybil defense, O(1) filters). */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  KLICKYMART_NOSTR_KINDS,
  NIP_CRAWL_NAMESPACE,
  NOSTR_KIND_MERCHANT_OFFERS,
  NOSTR_KIND_OFFER,
  buildCoreCatchupFilters,
  buildCrawlRecordFilter,
  buildMerchantOffersFilter,
  buildStallBoardFilters,
  canonicalOffersPayloadHash,
  deriveTaskState,
  parseCrawlRecordEvent,
  parseDomainClaimEvent,
  parseEndpointBindingEvent,
  parseStallEvent,
  parseStallOfferEvent,
  parseStoreSuggestionEvent,
  parseTaskAcceptanceEvent,
  parseTaskFulfillmentEvent,
  parseTaskNeedEvent,
  verifyMerchantOffersManifest,
} from "../../../../packages/protocol/src/index";

const PROTO_ROOT = path.resolve(__dirname, "../../../../packages/protocol");
const VECTORS = JSON.parse(readFileSync(path.join(PROTO_ROOT, "vectors/golden-vectors.json"), "utf8"));

describe("GO-KM-PHASE1-PROTOCOL-KIT standalone package", () => {
  it("has zero Cloudflare/Wrangler/D1/KV/Node-fs runtime dependencies inside packages/protocol/src", () => {
    const files = readdirSync(path.join(PROTO_ROOT, "src")).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) {
      const src = readFileSync(path.join(PROTO_ROOT, "src", f), "utf8");
      expect(src).not.toMatch(/cloudflare:|wrangler|D1Database|KVNamespace|node:fs|from ["']fs["']/);
    }
    const pkg = JSON.parse(readFileSync(path.join(PROTO_ROOT, "package.json"), "utf8"));
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@noble/hashes", "@noble/secp256k1"]);
  });

  it("ships Draft 2020-12 JSON Schemas for all 10 KlickyMart kinds", () => {
    const schemaFiles = readdirSync(path.join(PROTO_ROOT, "schemas")).filter((f) => f.endsWith(".schema.json"));
    expect(schemaFiles.length).toBe(10);
    const kindConsts = new Set<number>();
    for (const f of schemaFiles) {
      const doc = JSON.parse(readFileSync(path.join(PROTO_ROOT, "schemas", f), "utf8"));
      expect(doc.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      const k = doc.properties?.kind?.const ?? doc.properties?.event?.properties?.kind?.const;
      expect(typeof k).toBe("number");
      kindConsts.add(k);
    }
    for (const k of Object.values(KLICKYMART_NOSTR_KINDS)) {
      expect(kindConsts.has(k), `missing schema for kind ${k}`).toBe(true);
    }
  });

  it("locks namespace to klickymart and separates 30421 (stall offer) from 30423 (merchant offers)", () => {
    expect(NIP_CRAWL_NAMESPACE).toBe("klickymart");
    expect(NOSTR_KIND_OFFER).toBe(30421);
    expect(NOSTR_KIND_MERCHANT_OFFERS).toBe(30423);
    expect(VECTORS.meta.label_namespace).toBe("klickymart");
  });

  it("verifies RFC 8785 cross-language canonical hash golden vector (matching Python byte-for-byte)", () => {
    const computed = canonicalOffersPayloadHash(VECTORS.rfc8785_parity.payload);
    expect(computed).toBe(VECTORS.rfc8785_parity.expected_sha256);
  });

  it("validates every valid and invalid golden signed vector across all 10 kinds", () => {
    const K = VECTORS.kinds;
    const nowMs: number = VECTORS.meta.fixed_now_ms;

    // 31420: canonical klickymart, legacy nip-xx read-compat, strict rejection of nip-xx when disabled, bad sig rejected
    const r31420 = parseCrawlRecordEvent(K["31420"].valid);
    expect(r31420.ok).toBe(true);
    if (r31420.ok) {
      expect(r31420.value.namespace).toBe("klickymart");
      expect(r31420.value.labels).toContain("pay:lightning");
      expect(r31420.value.labels).toContain("guest:yes");
    }
    expect(parseCrawlRecordEvent(K["31420"].legacy_nip_xx).ok).toBe(true);
    expect(parseCrawlRecordEvent(K["31420"].legacy_nip_xx, { acceptLegacyNamespace: false }).ok).toBe(false);
    expect(parseCrawlRecordEvent(K["31420"].invalid).ok).toBe(false);

    // 30420: stall + additive v1.1 worker p-tag extraction
    const r30420 = parseStallEvent(K["30420"].valid);
    expect(r30420.ok).toBe(true);
    if (r30420.ok) expect(r30420.value.workers).toEqual([VECTORS.pubkeys.kid_pubkey]);
    expect(parseStallEvent(K["30420"].invalid).ok).toBe(false);

    // 30421: person stall offer only
    expect(parseStallOfferEvent(K["30421"].valid).ok).toBe(true);
    expect(parseStallOfferEvent(K["30421"].invalid).ok).toBe(false);

    // 30422: provisional endpoint binding
    expect(parseEndpointBindingEvent(K["30422"].valid).ok).toBe(true);
    expect(parseEndpointBindingEvent(K["30422"].invalid).ok).toBe(false);

    // 30423: merchant offers manifest accepts 30423 and rejects old kind 30421
    const activeMerchant = new Set<string>([VECTORS.pubkeys.merchant_pubkey]);
    const r30423 = verifyMerchantOffersManifest(JSON.stringify(K["30423"].valid_manifest), "roastco.com", activeMerchant, nowMs);
    expect(r30423.ok).toBe(true);
    if (r30423.ok) {
      expect(r30423.value.offers.find((o) => o.name === "HalfEvenTrap")?.price).toBe(2.675);
      expect(r30423.value.offers.find((o) => o.name === "Micro7")?.price).toBe(1e-7);
    }
    const rWrongKind = verifyMerchantOffersManifest(JSON.stringify(K["30423"].invalid_wrong_kind_30421), "roastco.com", activeMerchant, nowMs);
    expect(rWrongKind.ok).toBe(false);

    // 420 / 421 / 422 / 1420 / 1423
    expect(parseTaskNeedEvent(K["420"].valid).ok).toBe(true);
    expect(parseTaskNeedEvent(K["420"].invalid).ok).toBe(false);
    expect(parseTaskFulfillmentEvent(K["421"].valid).ok).toBe(true);
    expect(parseTaskFulfillmentEvent(K["421"].invalid).ok).toBe(false);
    expect(parseTaskAcceptanceEvent(K["422"].valid).ok).toBe(true);
    expect(parseTaskAcceptanceEvent(K["422"].invalid).ok).toBe(false);
    expect(parseStoreSuggestionEvent(K["1420"].valid).ok).toBe(true);
    expect(parseStoreSuggestionEvent(K["1420"].invalid).ok).toBe(false);
    expect(parseDomainClaimEvent(K["1423"].valid).ok).toBe(true);
    expect(parseDomainClaimEvent(K["1423"].invalid).ok).toBe(false);
  });

  it("enforces deterministic stall-task state and blocks a 10-key Sybil attack", () => {
    const S = VECTORS.stall_task_sybil;
    const stall = parseStallEvent(S.stall);
    const need = parseTaskNeedEvent(S.need);
    const workerFul = parseTaskFulfillmentEvent(S.worker_fulfillment);
    const ownerAcc = parseTaskAcceptanceEvent(S.owner_acceptance);
    expect(stall.ok && need.ok && workerFul.ok && ownerAcc.ok).toBe(true);
    if (!stall.ok || !need.ok || !workerFul.ok || !ownerAcc.ok) return;

    const sybilFuls = S.sybil_fulfillments.map((e: unknown) => parseTaskFulfillmentEvent(e)).filter((r: any) => r.ok).map((r: any) => r.value);
    const sybilAccs = S.sybil_acceptances.map((e: unknown) => parseTaskAcceptanceEvent(e)).filter((r: any) => r.ok).map((r: any) => r.value);
    expect(sybilFuls.length).toBe(10);
    expect(sybilAccs.length).toBe(10);

    // 1. Open with zero claims
    expect(deriveTaskState(need.value, [], []).state).toBe("open");

    // 2. 10 Sybil 421s + 10 Sybil 422s CANNOT close the task; non-author 422s are ignored
    const underAttack = deriveTaskState(need.value, sybilFuls, sybilAccs);
    expect(underAttack.state).toBe("submitted");
    expect(underAttack.acceptance).toBeNull();

    // 3. With additive v1.1 worker allowlist from 30420, 10 stranger 421s don't even move state off "open"
    const allowSet = new Set(stall.value.workers);
    const filteredAttack = deriveTaskState(need.value, sybilFuls, sybilAccs, { allowedWorkers: allowSet });
    expect(filteredAttack.state).toBe("open");
    expect(filteredAttack.valid_fulfillments.length).toBe(0);

    // 4. Allowed worker's 421 moves state to "submitted", ignoring all 10 sybils
    const submitted = deriveTaskState(need.value, [...sybilFuls, workerFul.value], sybilAccs, { allowedWorkers: allowSet });
    expect(submitted.state).toBe("submitted");
    expect(submitted.valid_fulfillments.map((f) => f.id)).toEqual([workerFul.value.id]);

    // 5. ONLY the 420 author's valid 422 moves state to "completed" with rail-agnostic payout recorded
    const completed = deriveTaskState(need.value, [...sybilFuls, workerFul.value], [...sybilAccs, ownerAcc.value], { allowedWorkers: allowSet });
    expect(completed.state).toBe("completed");
    expect(completed.acceptance?.id).toBe(ownerAcc.value.id);
    expect(completed.acceptance?.payout_rail).toBe("allowance");
  });

  it("builds O(1) REQ filters that stay well inside strfry limits", () => {
    const filters = [
      buildCrawlRecordFilter({ labels: ["status:crawled", "pay:lightning", "guest:yes"], tags: ["shopping"] }),
      ...buildStallBoardFilters({ ownerPubkey: VECTORS.pubkeys.parent_pubkey, stallSlug: "home-chores" }),
      buildMerchantOffersFilter({ domain: "roastco.com" }),
      ...buildCoreCatchupFilters(1796600000),
    ];
    for (let i = 0; i < filters.length; i++) {
      const bytes = new TextEncoder().encode(JSON.stringify(["REQ", `km-${i}`, filters[i]])).byteLength;
      expect(bytes).toBeLessThan(4096);
    }
    expect(filters[0]!["#L"]).toEqual(["klickymart", "nip-xx"]);
    expect(filters[5]!.kinds).toEqual([30423]);
  });
});
