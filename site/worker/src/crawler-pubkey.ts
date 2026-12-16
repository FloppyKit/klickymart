import { bech32 } from "@scure/base";
import { hexToBytes } from "@noble/hashes/utils.js";
import type { Snapshot } from "./index-mem";
export { discoverCrawlerPubkeyHex, DEFAULT_CRAWLER_PUBKEY_HEX, parseTrustedCrawlers } from "../../../packages/core/src/trusted-crawlers";

const HEX64 = /^[0-9a-f]{64}$/i;

export function hexToNpub(hex: string): string {
  if (!HEX64.test(hex)) throw new Error("invalid pubkey hex");
  // NIP-19: bech32("npub", the 32 key bytes). (KM-004: a leading zero byte here produced npubs no client could decode.)
  return bech32.encode("npub", bech32.toWords(hexToBytes(hex.toLowerCase())));
}

export function crawlerPubkeyHexFromSnapshot(snap: Snapshot, envHex?: string): string | null {
  if (envHex && HEX64.test(envHex)) return envHex.toLowerCase();
  return snap.meta.crawler_pubkey_hex ?? null;
}

export function crawlerNpubFromSnapshot(snap: Snapshot, envHex?: string): string | null {
  const hex = crawlerPubkeyHexFromSnapshot(snap, envHex);
  if (!hex) return null;
  try {
    return hexToNpub(hex);
  } catch {
    return null;
  }
}
