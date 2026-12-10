/** Strict relay URL validator. Control characters are rejected before trimming. */

const CTRL_RE = /[\u0000-\u001f\u007f]/;

export interface ValidRelayUrl {
  ok: true;
  url: string;
  scheme: "ws" | "wss";
  host: string;
  port: number | null;
  insecure: boolean;
}

export interface InvalidRelayUrl {
  ok: false;
  reason: string;
}

export type RelayUrlResult = ValidRelayUrl | InvalidRelayUrl;

function ipv4(host: string): number[] | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map((x) => Number(x));
  if (parts.some((n) => !Number.isInteger(n) || n > 255)) return null;
  if (m[0] !== parts.join(".")) return null;
  return parts;
}

/** Loopback, RFC1918, link-local, Tailscale CGNAT (100.64/10), ULA, or a Tailscale name. */
export function isPrivateRelayHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (
    h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".lan")
    || h.endsWith(".home.arpa") || h.endsWith(".internal") || h.endsWith(".ts.net")
  ) {
    return true;
  }
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  const v4 = ipv4(h);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h.includes(":")) {
    if (/^f[cd][0-9a-f:]*$/i.test(h)) return true;
    if (/^fe[89ab][0-9a-f:]*$/i.test(h)) return true;
    return false;
  }
  return false;
}

function validDns(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  if (host.includes("..") || host.startsWith(".") || host.endsWith(".")) return false;
  const labels = host.split(".");
  if (labels.some((l) => l.length < 1 || l.length > 63)) return false;
  return labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(l) || /^[a-z0-9]$/i.test(l));
}

/** Strict IPv6. Rejects unspecified `::`, `:::`, and malformed groups. Accepts `::1` and `2001:db8::1`. */
export function validIpv6(host: string): boolean {
  const h = host.toLowerCase();
  if (!h.includes(":") || h.includes(":::") || h.includes("%") || h.includes(".")) return false;
  if (h === "::") return false;
  if (h.startsWith(":") && !h.startsWith("::")) return false;
  if (h.endsWith(":") && !h.endsWith("::")) return false;
  const halves = h.split("::");
  if (halves.length > 2) return false;
  const parse = (part: string): string[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    return groups;
  };
  const left = parse(halves[0] ?? "");
  if (!left) return false;
  if (halves.length === 1) return left.length === 8;
  const right = parse(halves[1] ?? "");
  if (!right) return false;
  const count = left.length + right.length;
  return count >= 1 && count <= 7;
}

function acceptableDns(host: string): boolean {
  if (!validDns(host)) return false;
  const labels = host.split(".");
  // All-numeric last labels are only legal as a strict dotted-quad IPv4, handled separately.
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) return false;
  return true;
}

function splitHostPort(authority: string): { host: string; port: string | null } | null {
  if (!authority || authority.includes("@") || authority.includes("\\") || /\s/.test(authority)) return null;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return null;
    const host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    if (rest === "") return { host, port: null };
    if (!rest.startsWith(":")) return null;
    return { host, port: rest.slice(1) };
  }
  const idx = authority.lastIndexOf(":");
  if (idx === -1) return { host: authority, port: null };
  return { host: authority.slice(0, idx), port: authority.slice(idx + 1) };
}

export function validateRelayUrl(raw: unknown): RelayUrlResult {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 300) {
    return { ok: false, reason: "relay URL must be a short string" };
  }
  if (CTRL_RE.test(raw)) return { ok: false, reason: "relay URL contains a control character" };
  const s = raw.trim();
  if (!s) return { ok: false, reason: "relay URL is empty" };
  if (/\s/.test(s) || s.includes("\\") || s.includes("@")) {
    return { ok: false, reason: "relay URL contains whitespace, a backslash, or userinfo" };
  }
  const m = /^(wss?):\/\/([^/?#]+)([^?#]*)$/i.exec(s);
  if (!m) return { ok: false, reason: "relay URL must be ws:// or wss://" };
  const scheme = m[1]!.toLowerCase() as "ws" | "wss";
  const split = splitHostPort(m[2]!);
  if (!split) return { ok: false, reason: "relay URL has an invalid host" };
  const path = m[3] ?? "";
  if (path.includes("\\") || path.includes("@")) return { ok: false, reason: "relay URL path is invalid" };
  const host = split.host.toLowerCase();
  let port: number | null = null;
  if (split.port !== null) {
    if (!/^[1-9]\d{0,4}$/.test(split.port)) return { ok: false, reason: "relay port is invalid" };
    port = Number(split.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: "relay port is out of range" };
  }
  const v4 = ipv4(host);
  const isIp6 = host.includes(":") && validIpv6(host);
  if (host.includes(":") && !isIp6) return { ok: false, reason: "relay hostname is invalid" };
  if (v4 === null && !isIp6 && !acceptableDns(host)) return { ok: false, reason: "relay hostname is invalid" };
  if (scheme === "wss" && !host.includes(".") && !v4 && !isIp6 && host !== "localhost") {
    return { ok: false, reason: "relay hostname is invalid" };
  }
  if (scheme === "ws" && !isPrivateRelayHost(host)) {
    return { ok: false, reason: "ws:// is only allowed for loopback, LAN, or Tailscale relays" };
  }
  const hostFmt = isIp6 ? `[${host}]` : host;
  const portFmt = port === null ? "" : `:${port}`;
  const pathFmt = path && path !== "/" ? path : "";
  return {
    ok: true,
    url: `${scheme}://${hostFmt}${portFmt}${pathFmt}`,
    scheme,
    host,
    port,
    insecure: scheme === "ws",
  };
}
