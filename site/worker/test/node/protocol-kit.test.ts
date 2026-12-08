/** GO-KM-PHASE1-PROTOCOL-KIT: zero-Cloudflare Node tests for packages/protocol
 *  (Draft 2020-12 JSON Schema validation, compiled dist ESM, golden vectors, RFC 8785, Sybil defense, O(1) filters). */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  KLICKYMART_NOSTR_KINDS,
  MERCHANT_OFFERS_D_PREFIX,
  NIP_CRAWL_NAMESPACE,
  NOSTR_KIND_MERCHANT_OFFERS,
  NOSTR_KIND_OFFER,
  buildCoreCatchupFilters,
  buildCrawlRecordFilter,
  buildMerchantOffersFilter,
  buildStallBoardFilters,
  buildTaskResponsesFilter,
  canonicalJson,
  canonicalNumber,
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

/** Minimal Draft 2020-12 JSON Schema validator covering all keywords used in packages/protocol/schemas/*.schema.json. */
function validateSchema(schema: Record<string, any>, data: any, loc = "$"): string[] {
  const errs: string[] = [];
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matchesType = types.some((t: string) => {
      if (t === "null") return data === null;
      if (t === "array") return Array.isArray(data);
      if (t === "object") return typeof data === "object" && data !== null && !Array.isArray(data);
      if (t === "integer") return typeof data === "number" && Number.isInteger(data);
      if (t === "number") return typeof data === "number" && Number.isFinite(data);
      return typeof data === t;
    });
    if (!matchesType) {
      errs.push(`${loc}: expected type ${types.join("|")}`);
      return errs;
    }
  }
  if ("const" in schema && data !== schema.const) {
    errs.push(`${loc}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(data)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(data)) {
    errs.push(`${loc}: value ${JSON.stringify(data)} not in enum`);
  }
  if (typeof data === "string") {
    if (typeof schema.minLength === "number" && data.length < schema.minLength) {
      errs.push(`${loc}: length ${data.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && data.length > schema.maxLength) {
      errs.push(`${loc}: length ${data.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(data)) {
      errs.push(`${loc}: string does not match /${schema.pattern}/`);
    }
  }
  if (typeof data === "number") {
    if (typeof schema.minimum === "number" && data < schema.minimum) {
      errs.push(`${loc}: ${data} < minimum ${schema.minimum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && !(data > schema.exclusiveMinimum)) {
      errs.push(`${loc}: ${data} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
  }
  if (Array.isArray(data)) {
    if (typeof schema.minItems === "number" && data.length < schema.minItems) {
      errs.push(`${loc}: len ${data.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && data.length > schema.maxItems) {
      errs.push(`${loc}: len ${data.length} > maxItems ${schema.maxItems}`);
    }
    if (Array.isArray(schema.prefixItems)) {
      schema.prefixItems.forEach((sub: any, idx: number) => {
        if (idx < data.length) errs.push(...validateSchema(sub, data[idx], `${loc}[${idx}]`));
      });
    }
    if (schema.items && typeof schema.items === "object") {
      const start = Array.isArray(schema.prefixItems) ? schema.prefixItems.length : 0;
      for (let i = start; i < data.length; i++) {
        errs.push(...validateSchema(schema.items, data[i], `${loc}[${i}]`));
      }
    }
    if (schema.contains && typeof schema.contains === "object") {
      const hit = data.some((item) => validateSchema(schema.contains, item, `${loc}[*]`).length === 0);
      if (!hit) errs.push(`${loc}: no array item satisfied contains`);
    }
  }
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!(req in data)) errs.push(`${loc}: missing required property ${req}`);
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(data)) {
      if (k in props) {
        errs.push(...validateSchema(props[k], v, `${loc}.${k}`));
      } else if (schema.additionalProperties === false) {
        errs.push(`${loc}: additional property ${k} not allowed`);
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      errs.push(...validateSchema(sub, data, loc));
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((sub: any) => validateSchema(sub, data, loc).length === 0);
    if (!ok) errs.push(`${loc}: failed anyOf`);
  }
  return errs;
}

describe("GO-KM-PHASE1-PROTOCOL-KIT standalone package", () => {
  it("has zero Cloudflare/Wrangler/D1/KV/Node-fs runtime dependencies inside packages/protocol/src", () => {
    const files = readdirSync(path.join(PROTO_ROOT, "src")).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) {
      const src = readFileSync(path.join(PROTO_ROOT, "src", f), "utf8");
      expect(src).not.toMatch(/cloudflare:|wrangler|D1Database|KVNamespace|node:fs|from ["']fs["']/);
    }
    const pkg = JSON.parse(readFileSync(path.join(PROTO_ROOT, "package.json"), "utf8"));
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@noble/hashes", "@noble/secp256k1"]);
    expect(pkg.exports["."].default).toBe("./dist/index.js");
  });

  it("loads compiled packages/protocol/dist/*.js directly in plain Node ESM without a bundler", () => {
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import * as k from ${JSON.stringify(path.join(PROTO_ROOT, "dist/kinds.js"))};`,
          `import * as cj from ${JSON.stringify(path.join(PROTO_ROOT, "dist/canonical-json.js"))};`,
          `import * as f from ${JSON.stringify(path.join(PROTO_ROOT, "dist/filters.js"))};`,
          `if (k.NIP_CRAWL_NAMESPACE !== "klickymart") throw new Error("bad ns");`,
          `if (k.NOSTR_KIND_MERCHANT_OFFERS !== 30423) throw new Error("bad kind");`,
          `if (cj.canonicalJson({b:1,a:2}) !== '{"a":2,"b":1}') throw new Error("bad jcs");`,
          `if (f.buildMerchantOffersFilter({domain:"roastco.com"})["#d"][0] !== "klickymart-offers:roastco.com") throw new Error("bad filter");`,
          `console.log("STANDALONE_DIST_OK");`,
        ].join(" "),
      ],
      { encoding: "utf8" },
    );
    expect(out.trim()).toBe("STANDALONE_DIST_OK");
  });

  it("validates every valid golden vector against its Draft 2020-12 JSON Schema and rejects schema-invalid vectors", () => {
    const schemaFiles = readdirSync(path.join(PROTO_ROOT, "schemas")).filter((f) => f.endsWith(".schema.json"));
    expect(schemaFiles.length).toBe(10);
    const byKind = new Map<number, Record<string, any>>();
    for (const f of schemaFiles) {
      const doc = JSON.parse(readFileSync(path.join(PROTO_ROOT, "schemas", f), "utf8"));
      expect(doc.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      const k = doc.properties?.kind?.const ?? doc.properties?.event?.properties?.kind?.const;
      expect(typeof k).toBe("number");
      byKind.set(k, doc);
    }
    for (const k of Object.values(KLICKYMART_NOSTR_KINDS)) {
      expect(byKind.has(k), `missing schema for kind ${k}`).toBe(true);
    }

    const K = VECTORS.kinds;
    expect(validateSchema(byKind.get(31420)!, K["31420"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(31420)!, K["31420"].legacy_nip_xx)).toEqual([]);
    expect(validateSchema(byKind.get(30420)!, K["30420"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(30421)!, K["30421"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(30422)!, K["30422"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(30423)!, K["30423"].valid_manifest)).toEqual([]);
    expect(validateSchema(byKind.get(420)!, K["420"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(421)!, K["421"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(422)!, K["422"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(1420)!, K["1420"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(1423)!, K["1423"].valid)).toEqual([]);

    // Schema-invalid vectors MUST fail JSON Schema validation directly
    expect(validateSchema(byKind.get(30420)!, K["30420"].invalid).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30422)!, K["30422"].invalid).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, K["30423"].invalid_wrong_kind_30421).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(421)!, K["421"].invalid).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(422)!, K["422"].invalid_unmarked_e).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(1420)!, K["1420"].invalid).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(1423)!, K["1423"].invalid).length).toBeGreaterThan(0);
  });

  it("locks namespace to klickymart, separates 30421 from 30423, and aligns d-tag prefix", () => {
    expect(NIP_CRAWL_NAMESPACE).toBe("klickymart");
    expect(NOSTR_KIND_OFFER).toBe(30421);
    expect(NOSTR_KIND_MERCHANT_OFFERS).toBe(30423);
    expect(MERCHANT_OFFERS_D_PREFIX).toBe("klickymart-offers:");
    expect(VECTORS.meta.label_namespace).toBe("klickymart");
  });

  it("verifies RFC 8785 canonical JSON parity and rejects non-finite numbers", () => {
    const hash = canonicalOffersPayloadHash(VECTORS.rfc8785_parity.payload);
    expect(hash).toBe(VECTORS.rfc8785_parity.expected_sha256);
    expect(() => canonicalNumber(Number.NaN)).toThrow(RangeError);
    expect(() => canonicalNumber(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => canonicalNumber(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
    expect(() => canonicalJson({ price: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it("verifies all 10 kinds valid, invalid, and strict edge-case golden vectors", () => {
    const K = VECTORS.kinds;
    const nowMs = VECTORS.meta.fixed_now_ms as number;

    // 31420: canonical klickymart + legacy nip-xx + status mismatch rejection
    const r31420 = parseCrawlRecordEvent(K["31420"].valid, { acceptLegacyNamespace: false });
    expect(r31420.ok).toBe(true);
    if (r31420.ok) expect(r31420.value.namespace).toBe("klickymart");
    const rLegacy = parseCrawlRecordEvent(K["31420"].legacy_nip_xx, { acceptLegacyNamespace: true });
    expect(rLegacy.ok).toBe(true);
    expect(parseCrawlRecordEvent(K["31420"].legacy_nip_xx, { acceptLegacyNamespace: false }).ok).toBe(false);
    expect(parseCrawlRecordEvent(K["31420"].invalid).ok).toBe(false);
    const rStatusMismatch = parseCrawlRecordEvent(K["31420"].invalid_status_mismatch);
    expect(rStatusMismatch.ok).toBe(false);
    if (!rStatusMismatch.ok) expect(rStatusMismatch.code).toBe("status_mismatch");

    // 30420: stall / chore board + strict 4-field worker p tag
    const r30420 = parseStallEvent(K["30420"].valid);
    expect(r30420.ok).toBe(true);
    if (r30420.ok) expect(r30420.value.workers).toEqual([VECTORS.pubkeys.kid_pubkey]);
    expect(parseStallEvent(K["30420"].invalid).ok).toBe(false);
    const r3FieldWorker = parseStallEvent(K["30420"].malformed_3field_worker);
    expect(r3FieldWorker.ok).toBe(true);
    if (r3FieldWorker.ok) expect(r3FieldWorker.value.workers).toEqual([]);

    // 30421: person-posted stall offer
    expect(parseStallOfferEvent(K["30421"].valid).ok).toBe(true);
    expect(parseStallOfferEvent(K["30421"].invalid).ok).toBe(false);

    // 30422: provisional endpoint binding
    expect(parseEndpointBindingEvent(K["30422"].valid).ok).toBe(true);
    expect(parseEndpointBindingEvent(K["30422"].invalid).ok).toBe(false);

    // 30423: merchant offers manifest (unified d=klickymart-offers:<domain>, rejects 30421)
    const activeMerchant = new Set<string>([VECTORS.pubkeys.merchant_pubkey]);
    const r30423 = verifyMerchantOffersManifest(JSON.stringify(K["30423"].valid_manifest), "roastco.com", activeMerchant, nowMs);
    expect(r30423.ok).toBe(true);
    if (r30423.ok) {
      expect(r30423.value.offers.find((o) => o.name === "HalfEvenTrap")?.price).toBe(2.675);
      expect(r30423.value.offers.find((o) => o.name === "Micro7")?.price).toBe(1e-7);
    }
    expect(verifyMerchantOffersManifest(JSON.stringify(K["30423"].invalid_wrong_kind_30421), "roastco.com", activeMerchant, nowMs).ok).toBe(false);

    // 420 / 421 / 422 / 1420 / 1423
    expect(parseTaskNeedEvent(K["420"].valid).ok).toBe(true);
    expect(parseTaskNeedEvent(K["420"].invalid).ok).toBe(false);
    expect(parseTaskFulfillmentEvent(K["421"].valid).ok).toBe(true);
    expect(parseTaskFulfillmentEvent(K["421"].invalid).ok).toBe(false);
    expect(parseTaskAcceptanceEvent(K["422"].valid).ok).toBe(true);
    expect(parseTaskAcceptanceEvent(K["422"].invalid).ok).toBe(false);
    expect(parseTaskAcceptanceEvent(K["422"].invalid_unmarked_e).ok).toBe(false);
    expect(parseStoreSuggestionEvent(K["1420"].valid).ok).toBe(true);
    expect(parseStoreSuggestionEvent(K["1420"].invalid).ok).toBe(false);
    expect(parseDomainClaimEvent(K["1423"].valid).ok).toBe(true);
    expect(parseDomainClaimEvent(K["1423"].invalid).ok).toBe(false);
  });

  it("enforces deterministic stall-task state, unconditional 420->421->422 linkage, and 10-key Sybil defense", () => {
    const S = VECTORS.stall_task_sybil;
    const stall = parseStallEvent(S.stall);
    const need = parseTaskNeedEvent(S.need);
    const workerFul = parseTaskFulfillmentEvent(S.worker_fulfillment);
    const ownerAcc = parseTaskAcceptanceEvent(S.owner_acceptance);
    const unmatchedAcc = parseTaskAcceptanceEvent(S.owner_acceptance_unmatched_fulfillment);
    expect(stall.ok && need.ok && workerFul.ok && ownerAcc.ok && unmatchedAcc.ok).toBe(true);
    if (!stall.ok || !need.ok || !workerFul.ok || !ownerAcc.ok || !unmatchedAcc.ok) return;

    const sybilFuls = S.sybil_fulfillments.map((e: unknown) => parseTaskFulfillmentEvent(e)).filter((r: any) => r.ok).map((r: any) => r.value);
    const sybilAccs = S.sybil_acceptances.map((e: unknown) => parseTaskAcceptanceEvent(e)).filter((r: any) => r.ok).map((r: any) => r.value);
    expect(sybilFuls.length).toBe(10);
    expect(sybilAccs.length).toBe(10);

    // 1. Open with zero claims
    expect(deriveTaskState(need.value, [], []).state).toBe("open");

    // 2. Owner-signed 422 referencing an unmatched fulfillment ID MUST NOT complete the task even with no allowlist
    const unmatchedNoAllow = deriveTaskState(need.value, [], [unmatchedAcc.value]);
    expect(unmatchedNoAllow.state).toBe("open");
    expect(unmatchedNoAllow.acceptance).toBeNull();
    const unmatchedWithFul = deriveTaskState(need.value, [workerFul.value], [unmatchedAcc.value]);
    expect(unmatchedWithFul.state).toBe("submitted");
    expect(unmatchedWithFul.acceptance).toBeNull();

    // 3. 10 Sybil 421s + 10 Sybil 422s CANNOT close the task
    const underAttack = deriveTaskState(need.value, sybilFuls, sybilAccs);
    expect(underAttack.state).toBe("submitted");
    expect(underAttack.acceptance).toBeNull();

    // 4. With additive v1.1 worker allowlist from 30420, 10 stranger 421s don't move state off "open"
    const allowSet = new Set(stall.value.workers);
    const filteredAttack = deriveTaskState(need.value, sybilFuls, sybilAccs, { allowedWorkers: allowSet });
    expect(filteredAttack.state).toBe("open");
    expect(filteredAttack.valid_fulfillments.length).toBe(0);

    // 5. Allowed worker's 421 moves state to "submitted", ignoring all 10 sybils
    const submitted = deriveTaskState(need.value, [...sybilFuls, workerFul.value], sybilAccs, { allowedWorkers: allowSet });
    expect(submitted.state).toBe("submitted");
    expect(submitted.valid_fulfillments.map((f) => f.id)).toEqual([workerFul.value.id]);

    // 6. ONLY the 420 author's valid 422 linked to the valid 421 moves state to "completed"
    const completed = deriveTaskState(need.value, [...sybilFuls, workerFul.value], [...sybilAccs, ownerAcc.value], { allowedWorkers: allowSet });
    expect(completed.state).toBe("completed");
    expect(completed.acceptance?.id).toBe(ownerAcc.value.id);
    expect(completed.acceptance?.payout_rail).toBe("allowance");
  });

  it("builds O(1) REQ filters that do not require #a on 421/422 and stay inside strfry limits", () => {
    const crawlF = buildCrawlRecordFilter({ label: "pay:lightning", tags: ["shopping"] });
    const boardFs = buildStallBoardFilters({ ownerPubkey: VECTORS.pubkeys.parent_pubkey, stallSlug: "home-chores" });
    const respF = buildTaskResponsesFilter([VECTORS.kinds["420"].valid.id]);
    const offersF = buildMerchantOffersFilter({ domain: "roastco.com" });
    const catchupFs = buildCoreCatchupFilters(1796600000);
    const filters = [crawlF, ...boardFs, respF, offersF, ...catchupFs];
    for (let i = 0; i < filters.length; i++) {
      const bytes = new TextEncoder().encode(JSON.stringify(["REQ", `km-${i}`, filters[i]])).byteLength;
      expect(bytes).toBeLessThan(4096);
    }
    expect(crawlF["#L"]).toEqual(["klickymart", "nip-xx"]);
    expect(crawlF["#l"]).toEqual(["pay:lightning"]);
    // 421 filter queries by #p (owner), 422 queries by authors (owner) — neither requires optional #a
    const fulF = boardFs.find((f) => f.kinds?.includes(421))!;
    const accF = boardFs.find((f) => f.kinds?.includes(422))!;
    expect(fulF["#a"]).toBeUndefined();
    expect(fulF["#p"]).toEqual([VECTORS.pubkeys.parent_pubkey]);
    expect(accF["#a"]).toBeUndefined();
    expect(accF.authors).toEqual([VECTORS.pubkeys.parent_pubkey]);
    expect(respF["#e"]).toEqual([VECTORS.kinds["420"].valid.id]);
    expect(offersF.kinds).toEqual([30423]);
    expect(offersF["#d"]).toEqual(["klickymart-offers:roastco.com"]);
  });
});
