import { readFileSync, writeFileSync as fsWrite, existsSync, mkdirSync, symlinkSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as secp from "@noble/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

// Worker tests load packages/protocol/src/*.ts outside the site/ bundle. Node/workerd then
// resolves @noble/* from the repo root, not from site/node_modules. Point the gitignored
// root node_modules at the site install so GO-KM-ARB-2 can import the protocol verifier.
function linkRootNodeModules() {
  const siteNm = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules");
  const rootNm = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules");
  if (!existsSync(siteNm)) return;
  try {
    const st = lstatSync(rootNm);
    if (st.isSymbolicLink() || st.isDirectory()) return;
  } catch { /* missing */ }
  try { symlinkSync(siteNm, rootNm, "dir"); } catch { /* another install already owns it */ }
}
linkRootNodeModules();

// --check: write nothing; exit 1 if a generated file differs from what this script would write (drift guard).
// --if-stale: skip re-verifying if all outputs already exist and manifest input_sha256 matches source files.
const CHECK = process.argv.includes("--check");
const IF_STALE = process.argv.includes("--if-stale");
const drift = [];

function writeFileSync(path, data, { optionalOnCheck = false } = {}) {
  if (!CHECK) {
    mkdirSync(dirname(path), { recursive: true });
    return fsWrite(path, data);
  }
  if (optionalOnCheck && !existsSync(path)) return;
  const cur = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (cur !== data) drift.push(path);
}

process.on("exit", (code) => {
  if (!CHECK || code !== 0) return;
  if (drift.length) {
    console.error(`fixture drift: ${drift.join(", ")} (run: node site/scripts/embed-fixtures.js)`);
    process.exitCode = 1;
  } else {
    console.log("fixtures: no drift");
  }
});

const dir = dirname(fileURLToPath(import.meta.url));
const root = join(dir, "..");
const dataDir = join(root, "..", "data");
const catalogDir = join(root, "public", "_catalog");

function readOpt(p) {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
}

let events = readOpt(join(dataDir, "events.ndjson"));
if (!events) {
  console.warn("No data/events.ndjson — production catalog events will be empty");
}
const p2 = readOpt(join(dataDir, "events.path2-batch1.ndjson"));
if (p2) events = events ? `${events}\n${p2}` : p2;

const agentNative = readOpt(join(dataDir, "events.agent-native.ndjson"));
const offers = readOpt(join(dataDir, "offers.ndjson"));
const synth = readOpt(join(root, "fixtures/records.synthetic.ndjson"));

const inputHash = createHash("sha256")
  .update(events)
  .update("\0")
  .update(agentNative)
  .update("\0")
  .update(offers)
  .update("\0")
  .update(synth)
  .digest("hex");

const eventsAssetPath = join(catalogDir, "events.ndjson");
const agentNativeAssetPath = join(catalogDir, "agent-native.ndjson");
const offersAssetPath = join(catalogDir, "offers.ndjson");
const manifestAssetPath = join(catalogDir, "manifest.json");
const fixtureDataPath = join(root, "worker/src/fixture-data.ts");
const fixtureOffersPath = join(root, "worker/src/fixture-offers.ts");

if (IF_STALE && !CHECK) {
  const allPresent = [
    eventsAssetPath,
    agentNativeAssetPath,
    offersAssetPath,
    manifestAssetPath,
    fixtureDataPath,
    fixtureOffersPath,
  ].every((p) => existsSync(p));
  if (allPresent) {
    try {
      const m = JSON.parse(readFileSync(manifestAssetPath, "utf8"));
      if (m.input_sha256 === inputHash && m.verified_at_build === true) {
        console.log(`Catalog assets up to date (${m.events_count} events, ${m.agent_native_count} agent-native, ${m.offers_count} offers)`);
        process.exit(0);
      }
    } catch {
      /* rebuild */
    }
  }
}

// Verify every catalog event here (id + Schnorr sig) so the Worker does not spend CPU re-verifying on each cold start
// (that cost caused Cloudflare 1102 "Worker exceeded resource limits"). A bad event fails the build.
if (secp.hashes) {
  secp.hashes.sha256 = sha256;
  secp.hashes.hmacSha256 = (k, ...m) => hmac(sha256, k, secp.etc.concatBytes(...m));
}

let verified = 0;
for (const line of [...events.split("\n"), ...agentNative.split("\n")]) {
  if (!line.trim()) continue;
  const ev = JSON.parse(line);
  const id = bytesToHex(sha256(utf8ToBytes(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]))));
  if (id !== ev.id || !secp.schnorr.verify(hexToBytes(ev.sig), hexToBytes(ev.id), hexToBytes(ev.pubkey))) {
    console.error("embed-fixtures: invalid event", ev.id);
    process.exit(1);
  }
  verified++;
}

const eventsCount = events ? events.split("\n").filter((l) => l.trim()).length : 0;
const agentNativeCount = agentNative ? agentNative.split("\n").filter((l) => l.trim()).length : 0;
const offersCount = offers ? offers.split("\n").filter((l) => l.trim()).length : 0;
const synthCount = synth ? synth.split("\n").filter((l) => l.trim()).length : 0;

// Write verified catalog payloads to Workers Static Assets (site/public/_catalog/, gitignored)
// so the compiled Worker JS bundle stays tiny regardless of catalog/offer growth.
const opt = { optionalOnCheck: true };
writeFileSync(eventsAssetPath, events ? `${events}\n` : "", opt);
writeFileSync(agentNativeAssetPath, agentNative ? `${agentNative}\n` : "", opt);
writeFileSync(offersAssetPath, offers ? `${offers}\n` : "", opt);
writeFileSync(
  manifestAssetPath,
  `${JSON.stringify(
    {
      verified_at_build: verified > 0,
      verified_count: verified,
      events_count: eventsCount,
      agent_native_count: agentNativeCount,
      offers_count: offersCount,
      input_sha256: inputHash,
    },
    null,
    2,
  )}\n`,
  opt,
);

// Keep fixture-data.ts tiny: only synthetic preview fixtures + static-asset metadata.
const fixtureDataOut = `/** Generated by scripts/embed-fixtures.js — do not edit */
/** Static asset paths served through env.ASSETS (generated and Schnorr-verified at build time). */
export const CATALOG_ASSET_PATHS = {
  events: "/_catalog/events.ndjson",
  agentNative: "/_catalog/agent-native.ndjson",
  offers: "/_catalog/offers.ndjson",
  manifest: "/_catalog/manifest.json",
} as const;
/** Every catalog event in public/_catalog/ was id- and signature-checked at build time (${verified} events). */
export const EMBEDDED_EVENTS_VERIFIED_AT_BUILD = ${verified > 0};
/** Full catalog is served from env.ASSETS (not inlined in the Worker bundle). */
export const EMBEDDED_EVENTS_NDJSON = "";
export const EMBEDDED_RECORDS_FALLBACK_NDJSON = "";
export const EMBEDDED_AGENT_NATIVE_NDJSON = "";
export const EMBEDDED_SYNTHETIC_NDJSON = ${JSON.stringify(synth)};
/** @deprecated full catalog moved to CATALOG_ASSET_PATHS.events */
export const EMBEDDED_FIXTURE_NDJSON = "";
`;
writeFileSync(fixtureDataPath, fixtureDataOut);

// Keep fixture-offers.ts tiny: offers are served from env.ASSETS (/_catalog/offers.ndjson).
writeFileSync(
  fixtureOffersPath,
  `/** Generated by scripts/embed-fixtures.js — do not edit */
export const OFFERS_ASSET_PATH = "/_catalog/offers.ndjson";
export const EMBEDDED_OFFERS_NDJSON = "";
`,
);

console.log(`Verified ${verified} catalog events at build time`);
console.log(
  "Generated static catalog assets:",
  eventsCount,
  "events,",
  agentNativeCount,
  "agent-native,",
  offersCount,
  "offers,",
  synthCount,
  "synthetic (inlined)",
);
