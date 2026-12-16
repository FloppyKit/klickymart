#!/usr/bin/env node
/**
 * Generate the aggregate-only State of Agent Checkout report directly from
 * data/events.ndjson (+ events.path2-batch1.ndjson + events.agent-native.ndjson),
 * using the exact same main-index + mergeAgentNative precedence as the live Worker.
 * Zero individual merchants are named in output.
 *
 * Usage:
 *   node scripts/gen-state-report.mjs          # Markdown report
 *   node scripts/gen-state-report.mjs --json   # Deterministic aggregate JSON
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(__dirname);
const dataDir = join(repoRoot, "data");

function readLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
}

function getTag(tags, key) {
  const found = (tags ?? []).find((t) => Array.isArray(t) && t[0] === key && typeof t[1] === "string");
  return found ? found[1] : null;
}

function ingestNewestByDomain(paths) {
  const byDomain = new Map();
  for (const src of paths) {
    for (const line of readLines(src)) {
      const ev = JSON.parse(line);
      if (ev.kind !== 31420) continue;
      const d = (getTag(ev.tags, "d") ?? "").toLowerCase().trim();
      if (!d) continue;
      const prev = byDomain.get(d);
      if (!prev || ev.created_at > prev.created_at || (ev.created_at === prev.created_at && String(ev.id) < String(prev.id))) {
        byDomain.set(d, ev);
      }
    }
  }
  return byDomain;
}

function parseCatalog() {
  // Mirror site/worker/src/router.ts: ingest main catalog (events.ndjson + path2-batch1),
  // then mergeAgentNative (keep existing main row; only add new domains; overlay agent-native metadata).
  const mainByDomain = ingestNewestByDomain([
    join(dataDir, "events.ndjson"),
    join(dataDir, "events.path2-batch1.ndjson"),
  ]);
  const anEvents = ingestNewestByDomain([join(dataDir, "events.agent-native.ndjson")]);
  const agentNativeByDomain = new Map();

  for (const [d, ev] of anEvents.entries()) {
    let raw = {};
    try { raw = JSON.parse(ev.content || "{}"); } catch { raw = {}; }
    if (typeof raw.an_cat === "string" && raw.an_cat) {
      agentNativeByDomain.set(d, raw);
    }
    if (!mainByDomain.has(d)) {
      mainByDomain.set(d, ev);
    }
  }
  return { byDomain: mainByDomain, agentNativeByDomain };
}

function loadAgentNativeProbes() {
  const p = join(dataDir, "verify-402.agent-native.json");
  const out = new Map();
  if (!existsSync(p)) return out;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    const list = Array.isArray(raw) ? raw : [];
    for (const item of list) {
      if (item && typeof item.d === "string") out.set(item.d.toLowerCase().trim(), item);
    }
  } catch {}
  return out;
}

const BECH32_CS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function bech32Polymod(v) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const x of v) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ x;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= G[i];
  }
  return chk >>> 0;
}
function isBolt11Checksum(inv) {
  if (typeof inv !== "string" || inv.length < 8) return false;
  if (inv !== inv.toLowerCase() && inv !== inv.toUpperCase()) return false;
  const s = inv.toLowerCase();
  const pos = s.lastIndexOf("1");
  if (pos < 1 || pos + 7 > s.length) return false;
  const hrp = s.slice(0, pos);
  if (!/^ln(bc|tb|bcrt)[0-9]*[munp]?$/.test(hrp)) return false;
  const data = [];
  for (const c of s.slice(pos + 1)) {
    const d = BECH32_CS.indexOf(c);
    if (d < 0) return false;
    data.push(d);
  }
  const hx = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
  return bech32Polymod(hx.concat(data)) === 1;
}
function invoiceFromChallenge(ch) {
  const m = /invoice\s*=\s*"?([A-Za-z0-9]+)"?/i.exec(ch ?? "");
  return m ? m[1] : null;
}

function computeAggregate(byDomain, agentNativeByDomain) {
  const byStatus = {};
  const agDist = { "0": 0, "1": 0, "2": 0, "3": 0, unknown: 0 };
  const coDist = { "0": 0, "1": 0, "2": 0, "3": 0, unknown: 0 };
  const guest = { confirmed_true: 0, confirmed_false: 0, unknown: 0 };
  const blockers = {};
  const payCounts = {};
  const btcHist = { "0": 0, "1": 0, "2": 0, "3": 0, "4": 0, ungraded: 0 };
  const versions = {};
  const agentNative = { total: 0, verified_402: 0, bolt11_no_browser: 0 };
  const probes = loadAgentNativeProbes();
  const generatedAt = new Date().toISOString();

  for (const [d, ev] of byDomain.entries()) {
    let raw = {};
    try { raw = JSON.parse(ev.content || "{}"); } catch { raw = {}; }
    const status = typeof raw.status === "string" && raw.status ? raw.status : "unknown";
    byStatus[status] = (byStatus[status] ?? 0) + 1;

    const ag = typeof raw.ag === "number" ? String(raw.ag) : "unknown";
    agDist[ag] = (agDist[ag] ?? 0) + 1;

    const co = typeof raw.co === "number" ? String(raw.co) : "unknown";
    coDist[co] = (coDist[co] ?? 0) + 1;

    if (raw.guest === true || raw.guest === 1) guest.confirmed_true++;
    else if (raw.guest === false || raw.guest === 0) guest.confirmed_false++;
    else guest.unknown++;

    const btc = typeof raw.btc === "number" ? String(raw.btc) : "ungraded";
    btcHist[btc] = (btcHist[btc] ?? 0) + 1;

    const ver = typeof raw.v === "string" && raw.v.trim() ? raw.v.trim() : "unknown";
    versions[ver] = (versions[ver] ?? 0) + 1;

    let bk = "unknown";
    if (raw.checkout_map && raw.checkout_map.first_blocker && typeof raw.checkout_map.first_blocker.kind === "string" && raw.checkout_map.first_blocker.kind.trim()) {
      bk = raw.checkout_map.first_blocker.kind.trim();
    } else if (typeof raw.block === "string" && raw.block.trim()) {
      bk = raw.block.trim();
    }
    blockers[bk] = (blockers[bk] ?? 0) + 1;

    for (const scope of ["online", "instore", "unscoped"]) {
      const list = raw[`pay_${scope}`];
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        if (typeof c !== "string") continue;
        const base = c.split(":")[0];
        if (!payCounts[base]) payCounts[base] = { online: 0, instore: 0, unscoped: 0 };
        payCounts[base][scope]++;
      }
    }

    const an = agentNativeByDomain.get(d);
    if (an) {
      agentNative.total++;
      // Match registerAgentNative: verified-402 label comes from signed an_402.result === "verified-402"
      if (an.an_402 && an.an_402.result === "verified-402") agentNative.verified_402++;
      const pr = probes.get(d);
      const def = (x) => Boolean(x && ["verified-402", "no-402", "unreachable"].includes(String(x.result)));
      const usePr = Boolean(pr && def(pr) && (!def(an.an_402) || (pr.ts ?? 0) > (an.an_402?.ts ?? 0)));
      const src = usePr ? pr : (an.an_402 ?? pr ?? null);
      if (src && src.result === "verified-402" && src.http === 402 && src.proto === "l402" && isBolt11Checksum(invoiceFromChallenge(pr?.challenge))) {
        agentNative.bolt11_no_browser++;
      }
    }
  }

  return {
    report_version: "1.0",
    snapshot_version: `${generatedAt.slice(0, 19)}Z#events-v1`,
    generated_at: generatedAt,
    merchant_names_included: false,
    methodology_url: "https://klickymart.com/about",
    export_url: "https://klickymart.com/export.ndjson",
    total_stores: byDomain.size,
    by_status: byStatus,
    ag_distribution: agDist,
    co_distribution: coDist,
    guest_checkout: guest,
    first_blocker_counts: Object.fromEntries(Object.entries(blockers).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    pay_counts: payCounts,
    btc_histogram: btcHist,
    record_versions: Object.fromEntries(Object.entries(versions).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    agent_native: agentNative,
  };
}

function toMarkdown(r) {
  const pct = (n) => (r.total_stores ? `${((n / r.total_stores) * 100).toFixed(1)}%` : "0.0%");
  const lines = [
    "# State of Agent Checkout (Aggregate Report)",
    "",
    "> Reproducible aggregate counts from KlickyMart's signed CC0 store catalog. No individual merchants are named in this report.",
    "",
    `- **Total indexed stores:** ${r.total_stores}`,
    `- **Snapshot version:** \`${r.snapshot_version}\``,
    `- **Generated:** \`${r.generated_at}\``,
    `- **Methodology:** ${r.methodology_url}`,
    `- **Raw signed dataset (CC0):** ${r.export_url}`,
    "",
    "## Store reachability status",
    "| Status | Stores | Share |",
    "| :--- | ---: | ---: |",
    ...Object.entries(r.by_status)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k, v]) => `| \`${k}\` | ${v} | ${pct(v)} |`),
    "",
    "## Guest checkout & checkout depth",
    `- **Guest checkout confirmed:** ${r.guest_checkout.confirmed_true} (${pct(r.guest_checkout.confirmed_true)})`,
    `- **Account required:** ${r.guest_checkout.confirmed_false} (${pct(r.guest_checkout.confirmed_false)})`,
    `- **Guest status unknown (not observed):** ${r.guest_checkout.unknown} (${pct(r.guest_checkout.unknown)})`,
    "",
    "| Checkout depth (`co`) | Stores | Share |",
    "| :--- | ---: | ---: |",
    ...Object.entries(r.co_distribution).map(([k, v]) => `| \`${k}\` | ${v} | ${pct(v)} |`),
    "",
    "## First checkout blockers observed",
    "| Blocker kind | Stores | Share |",
    "| :--- | ---: | ---: |",
    ...Object.entries(r.first_blocker_counts).map(([k, v]) => `| \`${k}\` | ${v} | ${pct(v)} |`),
    "",
    "## Bitcoin privacy grades & agent-native rails",
    "| BTC grade | Stores | Share |",
    "| :--- | ---: | ---: |",
    ...Object.entries(r.btc_histogram).map(([k, v]) => `| \`${k}\` | ${v} | ${pct(v)} |`),
    "",
    `- **Agent-native listings:** ${r.agent_native.total} (HTTP 402 verified: ${r.agent_native.verified_402}; BOLT11 no-browser verified: ${r.agent_native.bolt11_no_browser})`,
    "",
  ];
  return lines.join("\n");
}

const { byDomain, agentNativeByDomain } = parseCatalog();
const report = computeAggregate(byDomain, agentNativeByDomain);
if (process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} else {
  process.stdout.write(toMarkdown(report));
}
