import { defineConfig } from "vitest/config";

// Full-catalog ingest pins. These import fixture-data.ts (~8MB), which exceeds
// workerd's 32 MiB inspector WebSocket, so they run in Node instead of the
// Cloudflare vitest pool.
export default defineConfig({
  test: {
    environment: "node",
    include: ["worker/test/node/**/*.test.ts"],
    exclude: ["**/e2e/**", "**/node_modules/**"],
  },
});
