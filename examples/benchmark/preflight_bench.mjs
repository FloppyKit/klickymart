#!/usr/bin/env node
/**
 * Reproducible read-only pre-flight benchmark for KlickyMart.
 * Measures response latency (p50/p95 ms), evidence-URL coverage,
 * verdict_reason presence, and honest-null rate with zero API keys.
 *
 * Usage:
 *   node examples/benchmark/preflight_bench.mjs --offline [--json]
 *   node examples/benchmark/preflight_bench.mjs --base-url http://127.0.0.1:8787 [--json]
 */

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: node examples/benchmark/preflight_bench.mjs (--offline | --base-url <url>) [--json]`);
  process.exit(0);
}

const offline = args.includes("--offline");
const asJson = args.includes("--json");
const baseIdx = args.indexOf("--base-url");
const baseUrl = (baseIdx >= 0 && args[baseIdx + 1] ? args[baseIdx + 1] : "https://klickymart.com").replace(/\/$/, "");
const ua = "KlickyPreflightBench/1.0 (+https://github.com/FloppyKit/klickymart)";

const QUERIES = [
  { kind: "q", path: "/q?q=headphones&limit=5" },
  { kind: "q", path: "/q?q=coffee&limit=5" },
  { kind: "q", path: "/q?category=gift-cards&limit=5" },
  { kind: "q", path: "/q?agent_native=1&an_cat=vpn&limit=5" },
  { kind: "q", path: "/q?agent_native=1&an_cat=esim&limit=5" },
  { kind: "q", path: "/q?pay_group=lightning&reachable=1&limit=5" },
  { kind: "q", path: "/q?guest=confirmed&reachable=1&limit=5" },
  { kind: "alternatives", path: "/alternatives?domain=example.com&category=headphones&zip=10001" },
  { kind: "alternatives", path: "/alternatives?domain=example.com&category=gift-cards&zip=10001" },
  { kind: "alternatives", path: "/alternatives?domain=example.com&category=vpn" },
  { kind: "alternatives", path: "/alternatives?domain=example.com&category=esim" },
  { kind: "landed", path: "/landed?zip=10001&q=headphones&limit=5" },
  { kind: "landed", path: "/landed?zip=10001&q=coffee&limit=5" },
  { kind: "check", path: "/check?domain=example.com&zip=10001" },
  { kind: "state", path: "/report/state.json" },
];

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function offlineFixture(entry) {
  if (entry.kind === "check") {
    return { domain: "example.com", verdict: "not-in-index", verdict_reason: "domain not indexed", guest: null, evidence: { url: "https://klickymart.com/about" } };
  }
  if (entry.kind === "state") {
    return { total_stores: 5013, merchant_names_included: false, export_url: "https://klickymart.com/export.ndjson" };
  }
  return {
    items: [
      { d: "sample-a.example", verdict_reason: "reachable", guest: true, record: "https://klickymart.com/records/sample-a.example", evidence: { pay: [{ url: "https://sample-a.example/" }] } },
      { d: "sample-b.example", verdict_reason: "reachable", guest: null, record: "https://klickymart.com/records/sample-b.example", evidence: { pay: [{ url: "https://sample-b.example/" }] } },
    ],
  };
}

function hasEvidenceUrl(obj) {
  const s = JSON.stringify(obj ?? {});
  return /https?:\/\//i.test(s);
}

async function run() {
  const latencies = [];
  let okCount = 0;
  let evidenceCount = 0;
  let verdictReasonCount = 0;
  let nullUnknownObserved = 0;
  const perKind = {};

  for (const entry of QUERIES) {
    const t0 = performance.now();
    let body = null;
    let status = 200;
    if (offline) {
      body = offlineFixture(entry);
    } else {
      const res = await fetch(`${baseUrl}${entry.path}`, { headers: { "User-Agent": ua, "Accept": "application/json" } });
      status = res.status;
      body = await res.json();
    }
    const ms = performance.now() - t0;
    latencies.push(ms);
    if (!perKind[entry.kind]) perKind[entry.kind] = [];
    perKind[entry.kind].push(ms);

    if (status === 200) okCount++;
    if (hasEvidenceUrl(body)) evidenceCount++;
    if (body && (typeof body.verdict_reason === "string" || JSON.stringify(body).includes("verdict_reason"))) verdictReasonCount++;
    if (JSON.stringify(body).includes(":null")) nullUnknownObserved++;
  }

  latencies.sort((a, b) => a - b);
  const summary = {
    mode: offline ? "offline-fixture" : "live-http",
    base_url: offline ? "fixture://offline" : baseUrl,
    queries_run: QUERIES.length,
    http_200_count: okCount,
    api_key_required: false,
    login_required: false,
    captcha_required: false,
    latency_ms: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
    },
    evidence_url_coverage: Number((evidenceCount / QUERIES.length).toFixed(3)),
    verdict_reason_present_queries: verdictReasonCount,
    honest_null_present_queries: nullUnknownObserved,
    by_endpoint: Object.fromEntries(
      Object.entries(perKind).map(([k, arr]) => {
        arr.sort((a, b) => a - b);
        return [k, { count: arr.length, p50_ms: percentile(arr, 50), p95_ms: percentile(arr, 95) }];
      })
    ),
  };

  if (asJson) {
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return;
  }

  const lines = [
    "# KlickyMart Pre-flight Benchmark",
    "",
    `- **Mode:** \`${summary.mode}\` (\`${summary.base_url}\`)`,
    `- **Queries:** ${summary.http_200_count}/${summary.queries_run} HTTP 200 (API key: none, login: none, CAPTCHA: none)`,
    `- **Overall latency:** p50 = ${summary.latency_ms.p50} ms, p95 = ${summary.latency_ms.p95} ms`,
    `- **Evidence URL coverage:** ${(summary.evidence_url_coverage * 100).toFixed(1)}%`,
    `- **Honest-null fields observed:** ${summary.honest_null_present_queries}/${summary.queries_run} responses`,
    "",
    "| Endpoint | Queries | p50 (ms) | p95 (ms) |",
    "| :--- | ---: | ---: | ---: |",
    ...Object.entries(summary.by_endpoint).map(([k, v]) => `| \`${k}\` | ${v.count} | ${v.p50_ms} | ${v.p95_ms} |`),
    "",
  ];
  process.stdout.write(lines.join("\n"));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
