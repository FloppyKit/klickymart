import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@klickymart/protocol": resolve("../packages/protocol/dist/index.js"),
      "@noble/hashes/hmac.js": resolve("node_modules/@noble/hashes/hmac.js"),
      "@noble/hashes/sha2.js": resolve("node_modules/@noble/hashes/sha2.js"),
      "@noble/hashes/utils.js": resolve("node_modules/@noble/hashes/utils.js"),
      "@noble/secp256k1": resolve("node_modules/@noble/secp256k1"),
    },
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.ts"],
  },
});
