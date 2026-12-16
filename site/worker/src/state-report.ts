/** Aggregate-only State of Agent Checkout report computed from signed catalog rows (no merchant names). */
import type { IndexRow } from "./index-mem";
import { computeStats, parseRaw } from "./records-api";
import { SITE_ENRICHER } from "./site-enricher";

export interface StateReport {
  report_version: string;
  snapshot_version: string;
  generated_at: string;
  merchant_names_included: false;
  methodology_url: string;
  export_url: string;
  total_stores: number;
  by_status: Record<string, number>;
  ag_distribution: Record<string, number>;
  co_distribution: Record<string, number>;
  guest_checkout: {
    confirmed_true: number;
    confirmed_false: number;
    unknown: number;
  };
  first_blocker_counts: Record<string, number>;
  pay_counts: Record<string, { online: number; instore: number; unscoped: number }>;
  btc_histogram: Record<string, number>;
  record_versions: Record<string, number>;
  agent_native: {
    total: number;
    verified_402: number;
    bolt11_no_browser: number;
  };
}

export function computeStateReport(
  rows: IndexRow[],
  snapshotVersion: string,
  origin = "https://klickymart.com",
  generatedAt = new Date().toISOString(),
): StateReport {
  const stats = computeStats(rows);
  const coDist: Record<string, number> = { "0": 0, "1": 0, "2": 0, "3": 0, unknown: 0 };
  const guest = { confirmed_true: 0, confirmed_false: 0, unknown: 0 };
  const blockers: Record<string, number> = {};
  const versions: Record<string, number> = {};
  const agentNative = { total: 0, verified_402: 0, bolt11_no_browser: 0 };

  for (const row of rows) {
    if (row.co === null || row.co === undefined) coDist.unknown = (coDist.unknown ?? 0) + 1;
    else coDist[String(row.co)] = (coDist[String(row.co)] ?? 0) + 1;

    if (row.guest === 1) guest.confirmed_true++;
    else if (row.guest === 0) guest.confirmed_false++;
    else guest.unknown++;

    const raw = parseRaw(row.raw_json);
    const ver = typeof raw.v === "string" && raw.v.trim() ? raw.v.trim() : "unknown";
    versions[ver] = (versions[ver] ?? 0) + 1;

    let blockerKind: string | null = null;
    const cm = raw.checkout_map as { first_blocker?: { kind?: unknown } } | undefined;
    if (cm && cm.first_blocker && typeof cm.first_blocker.kind === "string" && cm.first_blocker.kind.trim()) {
      blockerKind = cm.first_blocker.kind.trim();
    } else if (typeof raw.block === "string" && raw.block.trim()) {
      blockerKind = raw.block.trim();
    }
    const bk = blockerKind ?? "unknown";
    blockers[bk] = (blockers[bk] ?? 0) + 1;

    const an = SITE_ENRICHER.anOf?.(row.d) as { label?: string; an_402?: { result?: string } | null } | null | undefined;
    if (an) {
      agentNative.total++;
      if (an.label === "verified-402" || an.an_402?.result === "verified-402") agentNative.verified_402++;
      const rc = SITE_ENRICHER.railCheck?.(row.d) as { bolt11_no_browser?: { verified?: boolean } } | null | undefined;
      if (rc?.bolt11_no_browser?.verified === true) agentNative.bolt11_no_browser++;
    }
  }

  return {
    report_version: "1.0",
    snapshot_version: snapshotVersion,
    generated_at: generatedAt,
    merchant_names_included: false,
    methodology_url: `${origin}/about`,
    export_url: `${origin}/export.ndjson`,
    total_stores: rows.length,
    by_status: (stats.by_status as Record<string, number>) ?? {},
    ag_distribution: (stats.ag_distribution as Record<string, number>) ?? {},
    co_distribution: coDist,
    guest_checkout: guest,
    first_blocker_counts: Object.fromEntries(Object.entries(blockers).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    pay_counts: (stats.pay_counts as Record<string, { online: number; instore: number; unscoped: number }>) ?? {},
    btc_histogram: (stats.btc_histogram as Record<string, number>) ?? {},
    record_versions: Object.fromEntries(Object.entries(versions).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    agent_native: agentNative,
  };
}

export function renderStateReportMarkdown(r: StateReport): string {
  const pct = (n: number) => (r.total_stores ? `${((n / r.total_stores) * 100).toFixed(1)}%` : "0.0%");
  const lines = [
    "# State of Agent Checkout (Aggregate Report)",
    "",
    `> Reproducible aggregate counts from KlickyMart's signed CC0 store catalog. No individual merchants are named in this report.`,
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
    "## Reproduce locally",
    "```bash",
    "node scripts/gen-state-report.mjs --json",
    "```",
    "",
  ];
  return lines.join("\n");
}
