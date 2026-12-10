/** Public vs Private / Family relay profiles. Private mode replaces the pool completely. */

import { isPrivateRelayHost, validateRelayUrl } from "./relay-url.js";

export const PUBLIC_RELAY_PRESET = [
  "wss://relay.klickymart.com",
  "wss://nos.lol",
  "wss://relay.primal.net",
] as const;

export const KNOWN_PUBLIC_HOSTS = new Set([
  "relay.klickymart.com",
  "nos.lol",
  "relay.primal.net",
  "relay.damus.io",
  "relay.nostr.band",
  "relay.snort.social",
  "relay.nsec.app",
]);

export const RELAY_PROFILE_STORAGE_KEY = "km-client-relay-profile";

export interface RelayProfile {
  mode: "public" | "private";
  publicRelays: string[];
  privateRelay: string;
  /** Explicit "I operate this relay privately" for a custom non-local wss host. Never applies to known public hosts. */
  privateRelayAck?: boolean;
}

export function defaultRelayProfile(): RelayProfile {
  return { mode: "public", publicRelays: [...PUBLIC_RELAY_PRESET], privateRelay: "" };
}

export function activeRelays(profile: RelayProfile): string[] {
  if (profile.mode === "private") {
    const v = validateRelayUrl(profile.privateRelay);
    return v.ok ? [v.url] : [];
  }
  const out: string[] = [];
  for (const raw of profile.publicRelays) {
    const v = validateRelayUrl(raw);
    if (v.ok && v.scheme === "wss") out.push(v.url);
    else if (v.ok && v.insecure && isExplicitPrivatePreset(v.url)) out.push(v.url);
  }
  return out;
}

function isExplicitPrivatePreset(url: string): boolean {
  const v = validateRelayUrl(url);
  return v.ok && v.insecure;
}

/** Relays a publish or query is allowed to touch. Private mode never includes public presets. */
export function relaysForTransport(profile: RelayProfile): string[] {
  return activeRelays(profile);
}

export function profileUsesPublicRelay(profile: RelayProfile): boolean {
  return activeRelays(profile).some((url) => {
    const v = validateRelayUrl(url);
    return v.ok && KNOWN_PUBLIC_HOSTS.has(v.host);
  });
}

/**
 * True only for a custom non-local wss host. Known public relays and loopback/LAN/Tailscale
 * hosts cannot be acknowledged away.
 */
export function privateAckApplies(raw: string): boolean {
  const v = validateRelayUrl(raw);
  if (!v.ok || v.scheme !== "wss") return false;
  if (isPrivateRelayHost(v.host) || KNOWN_PUBLIC_HOSTS.has(v.host)) return false;
  return true;
}

/**
 * Family Task Board warning. Public mode always warns. Private mode warns for a missing relay,
 * any known public host, and any other non-local wss host unless the operator explicitly
 * acknowledged that they run that relay privately.
 */
export function showsPublicTaskWarning(profile: RelayProfile): boolean {
  if (profile.mode !== "private") return true;
  const relays = activeRelays(profile);
  if (relays.length !== 1) return true;
  const v = validateRelayUrl(relays[0]!);
  if (!v.ok) return true;
  if (KNOWN_PUBLIC_HOSTS.has(v.host)) return true;
  if (isPrivateRelayHost(v.host)) return false;
  return profile.privateRelayAck !== true;
}

export const BUNKER_ISOLATION_WARNING =
  "NIP-46 remote signing uses a bunker relay outside the Private / Family relay pool. Those signer connections are not isolated with the family relay, even though task traffic stays on the private relay.";

/** True when Private / Family Mode is on and a bunker relay is public or non-local. */
export function bunkerOutsidePrivatePool(profile: RelayProfile, bunkerRelays: readonly string[]): boolean {
  if (profile.mode !== "private" || bunkerRelays.length === 0) return false;
  return bunkerRelays.some((raw) => {
    const v = validateRelayUrl(raw);
    if (!v.ok) return true;
    return !isPrivateRelayHost(v.host) || KNOWN_PUBLIC_HOSTS.has(v.host);
  });
}

export const PUBLIC_TASK_WARNING =
  "Connected to public relays. Do not post kids' real names, home addresses, or household schedules here. Switch to a Private / Family relay first.";

export function normalizeProfile(input: Partial<RelayProfile> | null | undefined): RelayProfile {
  const base = defaultRelayProfile();
  if (!input || typeof input !== "object") return base;
  const mode = input.mode === "private" ? "private" : "public";
  const publicRelays = Array.isArray(input.publicRelays)
    ? input.publicRelays.filter((x): x is string => typeof x === "string" && validateRelayUrl(x).ok)
    : base.publicRelays;
  const privateRelay = typeof input.privateRelay === "string" && validateRelayUrl(input.privateRelay).ok
    ? validateRelayUrl(input.privateRelay).ok ? (validateRelayUrl(input.privateRelay) as { url: string }).url : ""
    : "";
  const ack = input.privateRelayAck === true && privateAckApplies(privateRelay);
  return {
    mode,
    publicRelays: publicRelays.length ? publicRelays : base.publicRelays,
    privateRelay,
    privateRelayAck: ack,
  };
}

export function loadRelayProfile(storage: Pick<Storage, "getItem"> | null): RelayProfile {
  if (!storage) return defaultRelayProfile();
  try {
    const raw = storage.getItem(RELAY_PROFILE_STORAGE_KEY);
    if (!raw) return defaultRelayProfile();
    return normalizeProfile(JSON.parse(raw) as Partial<RelayProfile>);
  } catch {
    return defaultRelayProfile();
  }
}

export function saveRelayProfile(storage: Pick<Storage, "setItem">, profile: RelayProfile): void {
  const safe = normalizeProfile(profile);
  storage.setItem(RELAY_PROFILE_STORAGE_KEY, JSON.stringify({
    mode: safe.mode,
    publicRelays: safe.publicRelays,
    privateRelay: safe.privateRelay,
    privateRelayAck: safe.privateRelayAck === true,
  }));
}
