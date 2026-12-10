/**
 * NIP-46 bunker:// sessions. The client ephemeral key and bunker secret live only in this object.
 * They are never written to localStorage, sessionStorage, cookies, URLs, logs, or events.
 */

import { generateSecretKey } from "nostr-tools/pure";
import { BunkerSigner, type BunkerPointer } from "nostr-tools/nip46";
import { validateRelayUrl } from "./relay-url.js";

const HEX64 = /^[0-9a-f]{64}$/;
const CTRL_RE = /[\u0000-\u001f\u007f]/;

export interface ParsedBunker {
  ok: true;
  remotePubkey: string;
  relays: string[];
  secret: string;
}

export interface BunkerParseError {
  ok: false;
  reason: string;
}

export function parseBunkerUri(raw: unknown): ParsedBunker | BunkerParseError {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2000) {
    return { ok: false, reason: "bunker URI is invalid" };
  }
  if (CTRL_RE.test(raw)) return { ok: false, reason: "bunker URI contains a control character" };
  const s = raw.trim();
  if (!s.startsWith("bunker://") || /\s/.test(s) || s.includes("\\")) {
    return { ok: false, reason: "bunker URI is invalid" };
  }
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { ok: false, reason: "bunker URI is invalid" };
  }
  if (url.protocol !== "bunker:" || url.username || url.password) {
    return { ok: false, reason: "bunker URI is invalid" };
  }
  const remote = (url.hostname || url.pathname.replace(/^\/+/, "")).toLowerCase();
  if (!HEX64.test(remote)) return { ok: false, reason: "bunker remote pubkey is invalid" };
  const relays = url.searchParams.getAll("relay");
  if (relays.length === 0) return { ok: false, reason: "bunker URI needs at least one relay" };
  const cleanRelays: string[] = [];
  for (const relay of relays) {
    const v = validateRelayUrl(relay);
    if (!v.ok) return { ok: false, reason: "bunker relay URL is invalid" };
    cleanRelays.push(v.url);
  }
  const secret = url.searchParams.get("secret");
  if (!secret || secret.length < 8 || secret.length > 200 || CTRL_RE.test(secret) || /\s/.test(secret) || secret.includes("\\")) {
    return { ok: false, reason: "bunker secret is invalid" };
  }
  return { ok: true, remotePubkey: remote, relays: cleanRelays, secret };
}

export interface BunkerSignerLike {
  connect(meta?: { name?: string }): Promise<void>;
  getPublicKey(): Promise<string>;
  signEvent(event: { kind: number; created_at: number; tags: string[][]; content: string }): Promise<{
    id: string;
    pubkey: string;
    sig: string;
    kind: number;
    created_at: number;
    tags: string[][];
    content: string;
  }>;
  close(): Promise<void>;
}

export class BunkerMemory {
  clientSecret: Uint8Array | null = null;
  bunkerSecret: string | null = null;
  remotePubkey: string | null = null;
  relays: string[] = [];
  signer: BunkerSignerLike | null = null;

  hold(opts: { clientSecret: Uint8Array; bunkerSecret: string; remotePubkey: string; relays: string[] }): void {
    this.wipeSecrets();
    this.clientSecret = opts.clientSecret;
    this.bunkerSecret = opts.bunkerSecret;
    this.remotePubkey = opts.remotePubkey;
    this.relays = opts.relays.slice();
  }

  wipeSecrets(): void {
    if (this.clientSecret) {
      this.clientSecret.fill(0);
      this.clientSecret = null;
    }
    this.bunkerSecret = null;
  }

  async close(): Promise<void> {
    const signer = this.signer;
    this.signer = null;
    this.wipeSecrets();
    this.remotePubkey = null;
    this.relays = [];
    if (signer) {
      try { await signer.close(); } catch { /* already closed */ }
    }
  }
}

export interface BunkerDeps {
  generateSecretKey: () => Uint8Array;
  createSigner: (clientSecret: Uint8Array, parsed: ParsedBunker) => BunkerSignerLike;
  connect: (signer: BunkerSignerLike) => Promise<void>;
  /** Test hook. Called after the memory object exists and secrets are held, before connect. */
  onMemory?: (memory: BunkerMemory) => void;
}

export function defaultBunkerDeps(): BunkerDeps {
  return {
    generateSecretKey,
    createSigner(clientSecret, parsed) {
      const pointer: BunkerPointer = { pubkey: parsed.remotePubkey, relays: parsed.relays, secret: parsed.secret };
      return BunkerSigner.fromBunker(clientSecret, pointer, { timeout: 8000 });
    },
    connect(signer) {
      return signer.connect({ name: "KlickyMart zero-server client" });
    },
  };
}

export async function connectBunker(uri: string, deps: BunkerDeps = defaultBunkerDeps(), timeoutMs = 8000): Promise<BunkerMemory> {
  const parsed = parseBunkerUri(uri);
  if (!parsed.ok) throw new Error(parsed.reason);
  const mem = new BunkerMemory();
  const clientSecret = deps.generateSecretKey();
  mem.hold({
    clientSecret,
    bunkerSecret: parsed.secret,
    remotePubkey: parsed.remotePubkey,
    relays: parsed.relays,
  });
  deps.onMemory?.(mem);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const signer = deps.createSigner(clientSecret, parsed);
    mem.signer = signer;
    await Promise.race([
      deps.connect(signer),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("bunker-timeout")), timeoutMs);
      }),
    ]);
    return mem;
  } catch (err) {
    await mem.close();
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Drop in-memory bunker material. Safe to call when no session is open. */
export async function wipeBunker(mem: BunkerMemory | null): Promise<void> {
  if (mem) await mem.close();
}
