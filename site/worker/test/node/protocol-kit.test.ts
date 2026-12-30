/** GO-KM-PHASE1-PROTOCOL-KIT: zero-Cloudflare Node tests for packages/protocol
 *  (full Draft 2020-12 JSON Schema validation with format/minContains/maxContains/contentSchema/oneOf,
 *   standalone plain Node ESM consumer testing root + /verify + /canonical exports,
 *   golden vectors, RFC 8785, Sybil defense, and O(1) REQ filters). */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { isIPv6 } from "node:net";
import os from "node:os";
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
  buildScoutNeedFilter,
  buildStallBoardFilters,
  buildTaskResponsesFilter,
  canonicalJson,
  canonicalNumber,
  canonicalOffersPayloadHash,
  deriveTaskState,
  inspectTlsProof,
  parseCrawlRecordEvent,
  parseDomainClaimEvent,
  parseEndpointBindingEvent,
  parseStallEvent,
  parseStallOfferEvent,
  parseScoutFulfillmentEvent,
  parseScoutNeedEvent,
  parseStoreSuggestionEvent,
  parseTaskAcceptanceEvent,
  parseTaskFulfillmentEvent,
  parseTaskNeedEvent,
  verifyMerchantOffersManifest,
} from "../../../../packages/protocol/src/index";

const PROTO_ROOT = path.resolve(__dirname, "../../../../packages/protocol");
const SITE_NM = path.resolve(__dirname, "../../../node_modules");
const VECTORS = JSON.parse(readFileSync(path.join(PROTO_ROOT, "vectors/golden-vectors.json"), "utf8"));

const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-](\d{2}):(\d{2}))$/;
const RFC3986_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/;
const RFC3986_QF_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;
const RFC3986_USERINFO_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*$/;
const RFC3986_REGNAME_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$/;
const RFC3986_IPVFUTURE_RE = /^[vV][0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+$/;
const RFC3986_PATH_ABEMPTY_RE = /^(?:\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})*)*$/;
const RFC3986_PATH_NOAUTH_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/;

function daysInGregorianMonth(year: number, month: number): number {
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

function isValidRfc3339DateTime(s: string): boolean {
  if (!/^[\x21-\x7E]+$/.test(s)) return false;
  const m = RFC3339_RE.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const tzH = m[8] !== undefined ? Number(m[8]) : 0;
  const tzM = m[9] !== undefined ? Number(m[9]) : 0;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInGregorianMonth(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 60) return false;
  if (tzH > 23 || tzM > 59) return false;
  if (second === 60) {
    const sign = m[7]!.startsWith("-") ? -1 : 1;
    const offsetMin = m[8] !== undefined ? sign * (tzH * 60 + tzM) : 0;
    const utcDt = new Date(Date.UTC(year, month - 1, day, hour, minute) - offsetMin * 60_000);
    const utcY = utcDt.getUTCFullYear();
    const utcM = utcDt.getUTCMonth() + 1;
    const utcD = utcDt.getUTCDate();
    const utcH = utcDt.getUTCHours();
    const utcMin = utcDt.getUTCMinutes();
    if (utcH !== 23 || utcMin !== 59 || utcD !== daysInGregorianMonth(utcY, utcM)) return false;
  }
  return true;
}

function isValidRfc3986Uri(s: string): boolean {
  if (!/^[\x21-\x7E]+$/.test(s)) return false;
  let rest = s;
  const hashIdx = rest.indexOf("#");
  if (hashIdx !== -1) {
    const frag = rest.slice(hashIdx + 1);
    if (!RFC3986_QF_RE.test(frag)) return false;
    rest = rest.slice(0, hashIdx);
  }
  const qIdx = rest.indexOf("?");
  if (qIdx !== -1) {
    const query = rest.slice(qIdx + 1);
    if (!RFC3986_QF_RE.test(query)) return false;
    rest = rest.slice(0, qIdx);
  }
  const sm = RFC3986_SCHEME_RE.exec(rest);
  if (!sm) return false;
  const hier = sm[2]!;
  if (hier.startsWith("//")) {
    const afterSlashes = hier.slice(2);
    const slashIdx = afterSlashes.indexOf("/");
    const authority = slashIdx === -1 ? afterSlashes : afterSlashes.slice(0, slashIdx);
    const pathPart = slashIdx === -1 ? "" : afterSlashes.slice(slashIdx);
    if (!RFC3986_PATH_ABEMPTY_RE.test(pathPart)) return false;
    const atIdx = authority.lastIndexOf("@");
    const hostPort = atIdx === -1 ? authority : authority.slice(atIdx + 1);
    if (atIdx !== -1 && !RFC3986_USERINFO_RE.test(authority.slice(0, atIdx))) return false;
    if (hostPort.startsWith("[")) {
      const closeIdx = hostPort.indexOf("]");
      if (closeIdx === -1) return false;
      const inner = hostPort.slice(1, closeIdx);
      const tail = hostPort.slice(closeIdx + 1);
      const validIpLit = RFC3986_IPVFUTURE_RE.test(inner) || (!inner.includes("%") && isIPv6(inner));
      if (!validIpLit) return false;
      if (tail !== "" && !/^:[0-9]*$/.test(tail)) return false;
    } else {
      const colonIdx = hostPort.lastIndexOf(":");
      const host = colonIdx === -1 ? hostPort : hostPort.slice(0, colonIdx);
      const port = colonIdx === -1 ? "" : hostPort.slice(colonIdx + 1);
      if (!RFC3986_REGNAME_RE.test(host)) return false;
      if (colonIdx !== -1 && !/^[0-9]*$/.test(port)) return false;
    }
    return true;
  }
  return RFC3986_PATH_NOAUTH_RE.test(hier);
}

/** Complete Draft 2020-12 JSON Schema validator for all keywords used in packages/protocol/schemas/*.schema.json
 *  including format (date-time, uri), minContains/maxContains, contentMediaType/contentSchema, and oneOf. */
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
    if (schema.format === "date-time") {
      if (!isValidRfc3339DateTime(data)) {
        errs.push(`${loc}: invalid RFC 3339 date-time format`);
      }
    } else if (schema.format === "uri") {
      if (!isValidRfc3986Uri(data)) {
        errs.push(`${loc}: invalid RFC 3986 uri format`);
      }
    }
    if (schema.contentMediaType === "application/json") {
      let decoded: unknown;
      try {
        decoded = JSON.parse(data);
      } catch {
        errs.push(`${loc}: content is not valid application/json`);
        decoded = undefined;
      }
      if (decoded !== undefined && schema.contentSchema && typeof schema.contentSchema === "object") {
        errs.push(...validateSchema(schema.contentSchema, decoded, `${loc}<json>`));
      }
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
      let matchCount = 0;
      for (const item of data) {
        if (validateSchema(schema.contains, item, `${loc}[*]`).length === 0) matchCount++;
      }
      const minC = typeof schema.minContains === "number" ? schema.minContains : 1;
      if (matchCount < minC) errs.push(`${loc}: contains matched ${matchCount} < minContains ${minC}`);
      if (typeof schema.maxContains === "number" && matchCount > schema.maxContains) {
        errs.push(`${loc}: contains matched ${matchCount} > maxContains ${schema.maxContains}`);
      }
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
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub: any) => validateSchema(sub, data, loc).length === 0).length;
    if (matches !== 1) errs.push(`${loc}: expected exactly 1 oneOf match, got ${matches}`);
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

  it("loads published root (.), /verify, /canonical, /kinds, and /filters exports in plain Node ESM without a bundler", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "km-proto-esm-"));
    try {
      const installedPkg = path.join(tmpDir, "node_modules/@klickymart/protocol");
      mkdirSync(installedPkg, { recursive: true });
      copyFileSync(path.join(PROTO_ROOT, "package.json"), path.join(installedPkg, "package.json"));
      cpSync(path.join(PROTO_ROOT, "dist"), path.join(installedPkg, "dist"), { recursive: true });
      symlinkSync(path.join(SITE_NM, "@noble"), path.join(tmpDir, "node_modules/@noble"));
      const vectorsPath = path.join(PROTO_ROOT, "vectors/golden-vectors.json");
      const script = [
        `import { readFileSync } from "node:fs";`,
        `import * as rootPkg from "@klickymart/protocol";`,
        `import { parseCrawlRecordEvent, verifyMerchantOffersManifest, deriveTaskState, parseTaskNeedEvent, parseTaskFulfillmentEvent, parseTaskAcceptanceEvent } from "@klickymart/protocol/verify";`,
        `import { canonicalOffersPayloadHash } from "@klickymart/protocol/canonical";`,
        `import { NIP_CRAWL_NAMESPACE, NOSTR_KIND_MERCHANT_OFFERS } from "@klickymart/protocol/kinds";`,
        `import { buildMerchantOffersFilter } from "@klickymart/protocol/filters";`,
        `const V = JSON.parse(readFileSync(${JSON.stringify(vectorsPath)}, "utf8"));`,
        `if (NIP_CRAWL_NAMESPACE !== "klickymart" || NOSTR_KIND_MERCHANT_OFFERS !== 30423) throw new Error("bad constants");`,
        `if (typeof rootPkg.verifyNostrEvent !== "function") throw new Error("root missing verifyNostrEvent");`,
        `if (canonicalOffersPayloadHash(V.rfc8785_parity.payload) !== V.rfc8785_parity.expected_sha256) throw new Error("bad hash");`,
        `if (!parseCrawlRecordEvent(V.kinds["31420"].valid, { acceptLegacyNamespace: false }).ok) throw new Error("31420 failed");`,
        `const mRes = verifyMerchantOffersManifest(JSON.stringify(V.kinds["30423"].valid_manifest), "roastco.com", new Set([V.pubkeys.merchant_pubkey]), V.meta.fixed_now_ms);`,
        `if (!mRes.ok) throw new Error("30423 failed");`,
        `const n = parseTaskNeedEvent(V.stall_task_sybil.need);`,
        `const f = parseTaskFulfillmentEvent(V.stall_task_sybil.worker_fulfillment);`,
        `const a = parseTaskAcceptanceEvent(V.stall_task_sybil.owner_acceptance);`,
        `if (!n.ok || !f.ok || !a.ok || deriveTaskState(n.value, [f.value], [a.value]).state !== "completed") throw new Error("task state failed");`,
        `if (buildMerchantOffersFilter({ domain: "roastco.com" })["#d"][0] !== "klickymart-offers:roastco.com") throw new Error("bad filter");`,
        `console.log("STANDALONE_EXPORTS_OK");`,
      ].join("\n");
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: tmpDir,
        encoding: "utf8",
      });
      expect(out.trim()).toBe("STANDALONE_EXPORTS_OK");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("shape-checks inert tls_proof with zero trust and does not fail a tag-less 31420", () => {
    const hash = "sha256:" + "ab".repeat(32);
    const ok = inspectTlsProof([["tls_proof", "tlsn", hash]], 31420);
    expect(ok).toMatchObject({ present: true, well_formed: true, tls_proof_verified: false, trust_delta: 0, warning: null });
    expect(inspectTlsProof([["tls_proof", "tlsn", hash + "\n"]], 31420).warning).toBe("tls_proof_malformed");
    expect(inspectTlsProof([["tls_proof", "tlsn", hash, "https://example.com/" + "a".repeat(400)]], 422).warning).toBe("tls_proof_oversize");
    expect(inspectTlsProof([["tls_proof", "tlsn", hash]], 421)).toMatchObject({ present: false, tls_proof_verified: false, trust_delta: 0 });
    expect(parseCrawlRecordEvent(VECTORS.kinds["31420"].valid, { acceptLegacyNamespace: false }).ok).toBe(true);
  });

  it("validates EVERY valid golden vector against strict Draft 2020-12 schemas and rejects malformed/duplicate/mismatched inputs", () => {
    const schemaFiles = readdirSync(path.join(PROTO_ROOT, "schemas")).filter((f) => f.endsWith(".schema.json"));
    expect(schemaFiles.length).toBe(12);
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
    const S = VECTORS.stall_task_sybil;
    // Validate EVERY valid event across all 10 kinds AND all 25 events in stall_task_sybil
    expect(validateSchema(byKind.get(31420)!, K["31420"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(31420)!, K["31420"].legacy_nip_xx)).toEqual([]);
    expect(validateSchema(byKind.get(30420)!, K["30420"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(30420)!, K["30420"].malformed_3field_worker)).toEqual([]);
    expect(validateSchema(byKind.get(30421)!, K["30421"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(30422)!, K["30422"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(30423)!, K["30423"].valid_manifest)).toEqual([]);
    expect(validateSchema(byKind.get(420)!, K["420"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(421)!, K["421"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(422)!, K["422"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(1420)!, K["1420"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(1423)!, K["1423"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(30425)!, K["30425"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(1426)!, K["1426"].valid)).toEqual([]);
    expect(validateSchema(byKind.get(30425)!, K["30425"].invalid_domain).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30425)!, K["30425"].invalid_missing_label).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(1426)!, K["1426"].invalid_missing_e).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(1426)!, K["1426"].invalid_missing_need_a).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30420)!, S.stall)).toEqual([]);
    expect(validateSchema(byKind.get(420)!, S.need)).toEqual([]);
    expect(validateSchema(byKind.get(421)!, S.worker_fulfillment)).toEqual([]);
    expect(validateSchema(byKind.get(422)!, S.owner_acceptance)).toEqual([]);
    expect(validateSchema(byKind.get(422)!, S.owner_acceptance_unmatched_fulfillment)).toEqual([]);
    for (const sf of S.sybil_fulfillments) expect(validateSchema(byKind.get(421)!, sf)).toEqual([]);
    for (const sa of S.sybil_acceptances) expect(validateSchema(byKind.get(422)!, sa)).toEqual([]);

    // Schema-invalid golden vectors MUST fail JSON Schema validation directly
    expect(validateSchema(byKind.get(31420)!, K["31420"].invalid_status_mismatch).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30420)!, K["30420"].invalid).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30422)!, K["30422"].invalid).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, K["30423"].invalid_wrong_kind_30421).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(421)!, K["421"].invalid).length).toBeGreaterThan(0);
    // 422 identical need/fulfillment IDs AND unmarked e tags MUST BOTH fail 422 JSON Schema directly
    expect(validateSchema(byKind.get(422)!, K["422"].invalid).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(422)!, K["422"].invalid_unmarked_e).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(1420)!, K["1420"].invalid).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(1423)!, K["1423"].invalid).length).toBeGreaterThan(0);

    // Explicit adversarial schema probes: {not-json}, duplicate required tags, strict RFC 3339 & RFC 3986 edge cases
    expect(validateSchema(byKind.get(30422)!, { ...K["30422"].valid, content: "{not-json}" }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30420)!, { ...K["30420"].valid, content: '{"name":"Missing offer"}' }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30420)!, { ...K["30420"].valid, tags: [...K["30420"].valid.tags, ["d", "dup-slug"]] }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(31420)!, { ...K["31420"].valid, tags: [...K["31420"].valid.tags, ["d", "dup.com"]] }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "not-a-timestamp" }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "2026-02-29T00:00:00Z" }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "2026-04-31T12:00:00Z" }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "2026-12-07T12:00:00+25:00" }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "2026-01-15T23:59:60Z" }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "2026-12-07T12:00:00Z\n" }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "2026-12-07T12:00:00Z\u2028" }).length).toBeGreaterThan(0);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "2026-06-30T23:59:60Z" })).toEqual([]);
    expect(
      validateSchema(byKind.get(30423)!, {
        ...K["30423"].valid_manifest,
        offers: [{ ...K["30423"].valid_manifest.offers[0], url: "https://[2001:db8::1]/p/1" }],
      }),
    ).toEqual([]);
    expect(validateSchema(byKind.get(30423)!, { ...K["30423"].valid_manifest, updated_at: "2024-02-29T23:59:59Z" })).toEqual([]);
    expect(
      validateSchema(byKind.get(30423)!, {
        ...K["30423"].valid_manifest,
        offers: [{ ...K["30423"].valid_manifest.offers[0], url: "https://roastco.com/p/1?a=b#frag" }],
      }),
    ).toEqual([]);
    for (const badUri of [
      "https://roastco.com/bad url",
      "https://roastco.com/p/%ZZ",
      "https://roastco.com/p/%2",
      "https://roastco.com/p/a<b",
      "https://roastco.com/#a#b",
      "https://roast[co.com/p/1",
      "https://roastco.com:abc/p/1",
      "https://roastco.com/p/1\n",
      "https://roastco.com/p/1\u2029",
      "https://[:::]/p/1",
      "https://[1:2:3:4:5:6:7:8:9]/p/1",
    ]) {
      expect(
        validateSchema(byKind.get(30423)!, {
          ...K["30423"].valid_manifest,
          offers: [{ ...K["30423"].valid_manifest.offers[0], url: badUri }],
        }).length,
        `expected bad RFC 3986 URI to fail: ${badUri}`,
      ).toBeGreaterThan(0);
    }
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

    // 420 / 421 / 422 / 1420 / 1423 (including runtime cross-field rejection of duplicate 422 e-tag IDs)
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
    const fulF = boardFs.find((f) => f.kinds?.includes(421))!;
    const accF = boardFs.find((f) => f.kinds?.includes(422))!;
    expect(fulF["#a"]).toBeUndefined();
    expect(fulF["#p"]).toEqual([VECTORS.pubkeys.parent_pubkey]);
    expect(accF["#a"]).toBeUndefined();
    expect(accF.authors).toEqual([VECTORS.pubkeys.parent_pubkey]);
    expect(respF["#e"]).toEqual([VECTORS.kinds["420"].valid.id]);
    expect(offersF.kinds).toEqual([30423]);
    expect(offersF["#d"]).toEqual(["klickymart-offers:roastco.com"]);
    const scoutF = buildScoutNeedFilter({ domain: "RoastCo.com", authors: Array.from({ length: 201 }, () => "ab".repeat(32)), since: 10, limit: 50 });
    expect(scoutF.kinds).toEqual([30425]);
    expect(scoutF["#L"]).toEqual(["klickymart"]);
    expect(scoutF["#d"]).toEqual(["roastco.com"]);
    expect(scoutF.authors).toHaveLength(200);
    expect(scoutF.since).toBe(10);
    for (const filt of catchupFs) {
      expect(filt.kinds).not.toContain(30425);
      expect(filt.kinds).not.toContain(1426);
    }
  });

  it("parses 30425 scout needs and 1426 fulfillments without touching stall 420 tasks", () => {
    const K = VECTORS.kinds;
    const need = parseScoutNeedEvent(K["30425"].valid);
    expect(need.ok).toBe(true);
    if (need.ok) {
      expect(need.value.domain).toBe("roastco.com");
      expect(need.value.scope).toBe("checkout");
      expect(need.value.reward).toBe("informational only");
      expect(need.value.max_age_s).toBe(86400);
    }
    expect(parseScoutNeedEvent(K["30425"].invalid_domain).ok).toBe(false);
    expect(parseScoutNeedEvent(K["30425"].invalid_missing_label).ok).toBe(false);
    expect(parseScoutNeedEvent(K["30425"].invalid_bad_sig).ok).toBe(false);
    const ful = parseScoutFulfillmentEvent(K["1426"].valid);
    expect(ful.ok).toBe(true);
    if (ful.ok && need.ok) {
      expect(ful.value.need_id).toBe(need.value.id);
      expect(ful.value.requester_pubkey).toBe(need.value.pubkey);
      expect(ful.value.domain).toBe("roastco.com");
      expect(ful.value.record_coord).toBe(`31420:${ful.value.pubkey}:roastco.com`);
      expect(ful.value.need_coord).toBe(`30425:${need.value.pubkey}:roastco.com`);
    }
    expect(parseScoutFulfillmentEvent(K["1426"].invalid_missing_e).ok).toBe(false);
    expect(parseScoutFulfillmentEvent(K["1426"].invalid_missing_need_a).ok).toBe(false);
    expect(parseScoutFulfillmentEvent(K["1426"].invalid_bad_sig).ok).toBe(false);
    expect(parseTaskNeedEvent(K["420"].valid).ok).toBe(true);
    expect(parseTaskNeedEvent(K["30425"].valid).ok).toBe(false);
    expect(parseScoutNeedEvent(K["420"].valid).ok).toBe(false);
  });
});
