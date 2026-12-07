import path from "node:path";
import { defineConfig } from "vitest/config";

// Full-catalog ingest pins and zero-Cloudflare Protocol Kit tests.
// Run in Node (not workerd) because embed-catalog imports ~8MB fixtures and
// packages/protocol is runtime-agnostic.
export default defineConfig({
  resolve: {
    alias: {
      "@noble/hashes": path.resolve(import.meta.dirname, "node_modules/@noble/hashes"),
      "@noble/secp256k1": path.resolve(import.meta.dirname, "node_modules/@noble/secp256k1"),
    },
  },
  test: {
    environment: "node",
    include: ["worker/test/node/**/*.test.ts"],
    exclude: ["**/e2e/**", "**/node_modules/**"],
  },
});
