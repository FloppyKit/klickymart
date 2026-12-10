/** Read-only browse, NIP-07, and in-memory NIP-46. Never an nsec field. */

import { decode as decodeNip19 } from "nostr-tools/nip19";
import { verifyNostrEvent, type NostrEvent } from "@klickymart/protocol";
import { BunkerMemory, connectBunker, wipeBunker, type BunkerDeps } from "./bunker.js";
import type { UnsignedEvent } from "./events.js";

const HEX64 = /^[0-9a-f]{64}$/;

export type Session =
  | { kind: "readonly" }
  | { kind: "nip07"; pubkey: string }
  | { kind: "nip46"; pubkey: string; memory: BunkerMemory };

export function emptySession(): Session {
  return { kind: "readonly" };
}

export function sessionPubkey(session: Session): string | null {
  return session.kind === "readonly" ? null : session.pubkey;
}

export function decodeViewer(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (HEX64.test(s)) return s.toLowerCase();
  if (s.startsWith("npub1")) {
    try {
      const dec = decodeNip19(s);
      if (dec.type === "npub" && HEX64.test(dec.data)) return dec.data;
    } catch {
      return null;
    }
  }
  return null;
}

interface Nip07 {
  getPublicKey(): Promise<string>;
  signEvent(event: UnsignedEvent): Promise<NostrEvent>;
}

function nip07(): Nip07 | null {
  const w = globalThis as unknown as { nostr?: Nip07 };
  if (!w.nostr?.getPublicKey || !w.nostr.signEvent) return null;
  return w.nostr;
}

export async function signInNip07(): Promise<Session> {
  const signer = nip07();
  if (!signer) throw new Error("No NIP-07 signer in this browser");
  const pubkey = (await signer.getPublicKey()).trim().toLowerCase();
  if (!HEX64.test(pubkey)) throw new Error("NIP-07 signer returned an invalid public key");
  return { kind: "nip07", pubkey };
}

export async function signInBunker(uri: string, deps?: BunkerDeps, timeoutMs = 8000): Promise<Session> {
  const memory = await connectBunker(uri, deps, timeoutMs);
  try {
    if (!memory.signer) throw new Error("bunker signer missing");
    const pubkey = (await memory.signer.getPublicKey()).trim().toLowerCase();
    if (!HEX64.test(pubkey)) throw new Error("bunker returned an invalid public key");
    return { kind: "nip46", pubkey, memory };
  } catch (err) {
    await memory.close();
    throw err;
  }
}

export async function signOut(session: Session): Promise<Session> {
  if (session.kind === "nip46") await wipeBunker(session.memory);
  return emptySession();
}

export async function signTemplate(session: Session, draft: UnsignedEvent): Promise<NostrEvent> {
  if (session.kind === "readonly") throw new Error("Read-only mode cannot publish");
  let signed: NostrEvent;
  if (session.kind === "nip07") {
    const signer = nip07();
    if (!signer) throw new Error("No NIP-07 signer in this browser");
    signed = await signer.signEvent(draft);
  } else {
    if (!session.memory.signer) throw new Error("Bunker session is closed");
    signed = await session.memory.signer.signEvent(draft);
  }
  if (signed.pubkey.toLowerCase() !== session.pubkey) throw new Error("Signer public key changed");
  const v = verifyNostrEvent(signed, draft.kind);
  if (!v.ok) throw new Error("Signed event failed verification");
  return signed;
}

export function installBunkerWipe(get: () => Session, set: (s: Session) => void): () => void {
  const wipe = () => {
    const cur = get();
    if (cur.kind === "nip46") {
      void cur.memory.close();
      set(emptySession());
    }
  };
  window.addEventListener("pagehide", wipe);
  window.addEventListener("beforeunload", wipe);
  return () => {
    window.removeEventListener("pagehide", wipe);
    window.removeEventListener("beforeunload", wipe);
  };
}
