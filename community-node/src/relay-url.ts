const LOCAL_WS_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class RelayUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayUrlError";
  }
}

function hostAllowed(host: string): boolean {
  if (!host || host.length > 253 || host.includes("\\") || host.includes("@")) return false;
  if (host.startsWith("[") && host.endsWith("]")) return host === "[::1]" || /^[0-9a-f:]+$/i.test(host.slice(1, -1));
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return host.split(".").every((part) => {
      const n = Number(part);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }
  const clean = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!clean || clean.includes("..")) return false;
  return clean.split(".").every((label) => HOST_LABEL.test(label));
}

/**
 * Fail-closed relay URL validation:
 * - Printable ASCII only, no spaces/controls/backslashes/credentials.
 * - wss:// allowed for valid hosts.
 * - ws:// allowed ONLY for loopback (localhost, 127.0.0.1, [::1]) or explicitly opted-in internal hosts
 *   (e.g. KM_ALLOW_INSECURE_WS_HOSTS=strfry inside docker-compose).
 */
export function validateRelayUrl(raw: string, allowInsecureHosts: ReadonlySet<string> = new Set()): string {
  if (typeof raw !== "string" || !raw) throw new RelayUrlError("relay URL is empty");
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 33 || code > 126) throw new RelayUrlError("relay URL must be printable ASCII with no spaces or control characters");
  }
  if (raw.includes("\\") || raw.includes("@")) {
    throw new RelayUrlError("relay URL must not contain credentials or backslashes");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RelayUrlError("relay URL is malformed");
  }
  if (parsed.username || parsed.password) throw new RelayUrlError("relay URL must not contain credentials");
  const proto = parsed.protocol.toLowerCase();
  if (proto !== "wss:" && proto !== "ws:") {
    throw new RelayUrlError("relay URL scheme must be wss:// (or ws:// on loopback/allowed internal host)");
  }
  const host = parsed.hostname.toLowerCase();
  if (!hostAllowed(host)) throw new RelayUrlError(`invalid relay host: ${host}`);
  if (proto === "ws:") {
    const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const isLocal = LOCAL_WS_HOSTS.has(host) || LOCAL_WS_HOSTS.has(bare);
    const isAllowedInternal = allowInsecureHosts.has(host) || allowInsecureHosts.has(bare);
    if (!isLocal && !isAllowedInternal) {
      throw new RelayUrlError(`refusing plaintext ws:// to non-loopback host: ${host}`);
    }
  }
  return parsed.toString();
}

export function parseAllowInsecureHosts(raw: string | undefined | null): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(/[\s,]+/)) {
    const h = part.trim().toLowerCase();
    if (h && hostAllowed(h)) out.add(h);
  }
  return out;
}
