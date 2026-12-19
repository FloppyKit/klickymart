import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";

const dir = path.dirname(fileURLToPath(import.meta.url));

function loadFixtures(): string {
  const sample = readFileSync(path.join(dir, "fixtures/records.sample.ndjson"), "utf8");
  let synth = "";
  try {
    synth = readFileSync(path.join(dir, "fixtures/records.synthetic.ndjson"), "utf8");
  } catch {
    /* optional */
  }
  return [sample, synth].filter(Boolean).join("\n");
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(dir, "worker/migrations"));
  return {
    resolve: {
      alias: [
        { find: "@noble/secp256k1", replacement: path.resolve(dir, "node_modules/@noble/secp256k1") },
        { find: "@noble/hashes/", replacement: path.resolve(dir, "node_modules/@noble/hashes") + "/" },
      ],
    },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            FIXTURE_NDJSON: loadFixtures(),
            USE_TEST_FIXTURES: "1",
            AUTH_SECRET: "test-only-auth-secret",
            SUBMIT_SALT: "test-only-submit-salt",
            // R12-201: tests never dial real relays. The INGESTER DO (woken by /stats/ingest.json and others) connects to
            // RELAY_URLS; "none" parses to an empty relay list, so it connects to nothing.
            RELAY_URLS: "none",
            // Existing tests exercise the on path; flags-off.test.ts overrides both to off.
            CHECKOUT_QUOTES_ENABLED: "true",
            PENDING_QUEUE_ENABLED: "true",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./worker/test/setup.ts"],
      exclude: ["**/e2e/**", "**/node_modules/**", "**/worker/test/node/**"],
    },
  };
});
