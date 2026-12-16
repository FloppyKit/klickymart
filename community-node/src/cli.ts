#!/usr/bin/env node
import { parseTrustedCrawlers } from "@klickymart/core";
import { CommunityStore } from "./store.js";
import { parseAllowInsecureHosts, validateRelayUrl } from "./relay-url.js";
import { syncFromRelay } from "./sync.js";
import { createCommunityServer, resolveDefaultClientDir } from "./server.js";

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const syncOnce = args.has("--sync-once");

  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || "8787");
  const dbPath = process.env.KM_DB_PATH || "./data/community.sqlite";
  const trustedCrawlersList = process.env.KM_TRUSTED_CRAWLERS_LIST?.trim() || null;
  const trustedCrawlers = parseTrustedCrawlers(process.env.KM_TRUSTED_CRAWLERS, !trustedCrawlersList);
  const allowInsecure = parseAllowInsecureHosts(process.env.KM_ALLOW_INSECURE_WS_HOSTS);
  const rawRelays = parseList(process.env.KM_RELAYS ?? "ws://127.0.0.1:7777");
  const relays = rawRelays.map((u) => validateRelayUrl(u, allowInsecure));
  const seedFiles = parseList(process.env.KM_SEED_FILES);
  const clientDir = process.env.KM_CLIENT_DIR === "off"
    ? null
    : (process.env.KM_CLIENT_DIR || resolveDefaultClientDir(process.cwd()));
  const syncIntervalSec = Math.max(0, Number(process.env.KM_SYNC_INTERVAL_S || "86400"));

  const store = new CommunityStore({ dbPath, trustedCrawlers, trustedCrawlersList });

  for (const f of seedFiles) {
    const r = store.loadNdjsonFile(f);
    console.log(`[seed] ${f}: total=${r.total} accepted=${r.accepted} rejected=${r.rejected}`);
  }

  const runSync = async () => {
    for (const relay of relays) {
      const report = await syncFromRelay(store, relay, { allowInsecureHosts: allowInsecure });
      console.log(`[sync] ${report.relay}: received=${report.received} accepted=${report.accepted} rejected=${report.rejected}${report.timedOut ? " timedOut=1" : ""}${report.truncatedSameTs ? " truncatedSameTs=1" : ""}${report.error ? ` error=${report.error}` : ""}`);
    }
  };

  if (relays.length) {
    await runSync();
  }

  if (syncOnce) {
    store.close();
    return;
  }

  const server = createCommunityServer({ store, host, port, relays, clientDir });
  let timer: ReturnType<typeof setInterval> | null = null;
  if (syncIntervalSec > 0 && relays.length) {
    timer = setInterval(() => {
      void runSync();
    }, syncIntervalSec * 1000);
    timer.unref();
  }

  server.listen(port, host, () => {
    const snap = store.getSnapshot();
    console.log(`[community-node] listening on http://${host}:${port} (stores=${snap.rows.length}, relays=${relays.join(",")}, client=${clientDir ? "on" : "off"})`);
  });

  const shutdown = () => {
    if (timer) clearInterval(timer);
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[community-node] fatal:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
