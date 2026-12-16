import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ingestFromNdjsonText } from "../../src/ingest";
import { clearAgentNative, mergeAgentNative } from "../../src/agent-native";
import { rowsToSnapshot } from "../../src/index-mem";
import { computeStateReport } from "../../src/state-report";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "../../../..");

describe("GO-KM-BEACON-2 parity: scripts/gen-state-report.mjs matches Worker computeStateReport", () => {
  it("matches every aggregate histogram exactly on the full production catalog", async () => {
    const mainNdjson = [
      readFileSync(join(repoRoot, "data/events.ndjson"), "utf8"),
      readFileSync(join(repoRoot, "data/events.path2-batch1.ndjson"), "utf8"),
    ].join("\n");
    const anNdjson = readFileSync(join(repoRoot, "data/events.agent-native.ndjson"), "utf8");

    const main = await ingestFromNdjsonText(mainNdjson, {
      allowSynthetic: false,
      verifyEvents: false,
      sourceLabel: "nostr-31420-ndjson",
      contentHash: "events-v1",
    });
    const an = await ingestFromNdjsonText(anNdjson, {
      allowSynthetic: false,
      verifyEvents: false,
      sourceLabel: "nostr-31420-agent-native",
    });
    clearAgentNative();
    mergeAgentNative(main.rows, an.rows);
    const snap = rowsToSnapshot([...main.rows.values()], main.report.version, main.report.source);
    const workerReport = computeStateReport(snap.rows, snap.version, "https://klickymart.com", "FIXED");

    const rawOut = execFileSync(process.execPath, [join(repoRoot, "scripts/gen-state-report.mjs"), "--json"], {
      encoding: "utf8",
    });
    const cliReport = JSON.parse(rawOut);

    expect(cliReport.report_version).toBe(workerReport.report_version);
    expect(cliReport.merchant_names_included).toBe(false);
    expect(typeof cliReport.snapshot_version).toBe("string");
    expect(typeof cliReport.generated_at).toBe("string");
    expect(cliReport.total_stores).toBe(workerReport.total_stores);
    expect(cliReport.by_status).toEqual(workerReport.by_status);
    expect(cliReport.ag_distribution).toEqual(workerReport.ag_distribution);
    expect(cliReport.co_distribution).toEqual(workerReport.co_distribution);
    expect(cliReport.guest_checkout).toEqual(workerReport.guest_checkout);
    expect(cliReport.first_blocker_counts).toEqual(workerReport.first_blocker_counts);
    expect(cliReport.pay_counts).toEqual(workerReport.pay_counts);
    expect(cliReport.btc_histogram).toEqual(workerReport.btc_histogram);
    expect(cliReport.record_versions).toEqual(workerReport.record_versions);
    expect(cliReport.agent_native).toEqual(workerReport.agent_native);
  });
});
