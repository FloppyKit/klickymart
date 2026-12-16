/** Public, git-tracked changelog for KlickyMart releases, crawl batches, and verdict corrections. */

export type ChangelogCategory = "protocol" | "site" | "crawl" | "correction";

export interface ChangelogEntry {
  date: string; // YYYY-MM-DD (America/Chicago release date)
  category: ChangelogCategory;
  title: string;
  summary: string;
  ref?: string;
}

export const CHANGELOG_CATEGORIES: readonly ChangelogCategory[] = ["protocol", "site", "crawl", "correction"];

/** Reverse-chronological verified log derived from FloppyKit/klickymart git history. */
export const CHANGELOG_ENTRIES: readonly ChangelogEntry[] = [
  {
    date: "2026-12-16",
    category: "site",
    title: "Public /changelog, synced CASCADE.md, and aggregate /report/state.json",
    summary: "Added machine- and human-readable /changelog (+ /changelog.json) with a dedicated correction category, synced CASCADE.md to shipped Phases 1-5, and added aggregate-only /report/state.json backed by reproducible scripts/gen-state-report.mjs.",
    ref: "GO-KM-BEACON-2-CHANGELOG-AND-STATE-REPORT",
  },
  {
    date: "2026-12-16",
    category: "site",
    title: "Compact /llms.txt routing index (<= 8 KB) and klickymart review tag fix",
    summary: "Trimmed /llms.txt from 46.7 KB down to a compact <= 8 KB routing map while keeping the full parameter reference, MCP schemas, and OpenAPI paths at /llms-full.txt; replaced the stale nip-xx label example in REVIEW_GUIDE with klickymart.",
    ref: "144904c",
  },
  {
    date: "2026-12-15",
    category: "protocol",
    title: "Phase 5: Stall Tasks v1.1 and optional NIP-99 (30402) interop bridge",
    summary: "Shipped optional 30420 worker allowlists, relay-synced recurring task blueprints (420), and opt-in NIP-99 (30402) listing export and read-only display in the zero-server /client/ app (zero ranking or score weight).",
    ref: "8b53283",
  },
  {
    date: "2026-12-15",
    category: "crawl",
    title: "Phase 4b: Federated klicky-crawl CLI and NIP-51 trusted crawler lists",
    summary: "Packaged standalone klicky-crawl CLI so independent operators can crawl honestly, sign canonical L=klickymart kind 31420 records, and publish NIP-51 (kind 30000) trusted crawler lists.",
    ref: "145c794",
  },
  {
    date: "2026-12-15",
    category: "site",
    title: "Phase 4a: Portable Community Node and @klickymart/core extraction",
    summary: "Extracted query/filter logic into @klickymart/core and shipped a 1-command Docker Compose Community Node (strfry with NIP-77 Negentropy + SQLite HTTP/MCP indexer) with zero Cloudflare dependency.",
    ref: "632dc2e",
  },
  {
    date: "2026-12-15",
    category: "crawl",
    title: "Re-signed 5,026 store events onto canonical klickymart namespace",
    summary: "Migrated historical kind 31420 store records from legacy nip-xx labels to the canonical klickymart NIP-32 namespace with 100% BIP-340 signature verification.",
    ref: "7e126cd",
  },
  {
    date: "2026-12-15",
    category: "correction",
    title: "Prevented blank /check HTML response from being cached for JSON callers",
    summary: "Fixed a cache-key edge case where a blank /check domain HTML form could be served to a subsequent JSON API caller, and dropped frame-ancestors from the /client/ meta tag.",
    ref: "b234c62",
  },
  {
    date: "2026-12-10",
    category: "correction",
    title: "Fixed NIP-01 REQ filter matching and replaceable-event tie-breaker",
    summary: "Aligned replaceable-event tie-breaking to keep the lowest event id on equal created_at timestamps and fixed mobile 390px horizontal overflow on local stall cards.",
    ref: "8383373",
  },
  {
    date: "2026-12-07",
    category: "protocol",
    title: "Phase 1: Standalone @klickymart/protocol kit and kind 30423 split",
    summary: "Shipped zero-Cloudflare BIP-340 verifiers, RFC 8785 canonicalizer, Draft 2020-12 JSON Schemas, and golden signed test vectors; locked namespace klickymart and split domain-hosted merchant offers onto kind 30423.",
    ref: "cb38619",
  },
  {
    date: "2026-12-06",
    category: "site",
    title: "Externalized verified catalog assets out of Worker JS bundle",
    summary: "Moved build-time Schnorr-verified store and offer NDJSON payloads into Cloudflare Workers Static Assets (env.ASSETS) to stay well inside free-tier script size limits.",
    ref: "ef67b50",
  },
];

export function renderChangelogMarkdown(origin: string): string {
  const lines = [
    "# KlickyMart Changelog",
    "",
    `> Public, git-tracked record of protocol releases, crawl batches, site updates, and verdict/bug corrections at ${origin}.`,
    "",
    `JSON feed: ${origin}/changelog.json | Live aggregate stats: ${origin}/report/state.json | Data license: CC0-1.0`,
    "",
  ];
  for (const e of CHANGELOG_ENTRIES) {
    const refPart = e.ref ? ` (\`${e.ref}\`)` : "";
    lines.push(`- **${e.date}** [${e.category}] **${e.title}**${refPart}: ${e.summary}`);
  }
  lines.push("");
  return lines.join("\n");
}
