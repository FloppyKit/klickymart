import path from "node:path";
import { defineConfig } from "vitest/config";

// Full-catalog ingest pins and zero-Cloudflare Protocol Kit tests.
// Run in Node (not workerd) because embed-catalog imports ~8MB fixtures and
// packages/protocol is runtime-agnostic.
export default defineConfig({
  resolve: {
    alias: [
      { find: "@noble/secp256k1", replacement: path.resolve(import.meta.dirname, "node_modules/@noble/secp256k1") },
      { find: "@noble/hashes/", replacement: path.resolve(import.meta.dirname, "node_modules/@noble/hashes") + "/" },
    ],
  },
  test: {
    environment: "node",
    include: ["worker/test/node/**/*.test.ts"],
    exclude: ["**/e2e/**", "**/node_modules/**"],
  },
});
