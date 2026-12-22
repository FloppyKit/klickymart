/** #draft= handoff shared with /local and MCP build_stall_event / build_offer_event. Never signs or submits. */

export const DRAFT_BANNER = "Draft loaded — sign in (if needed), review every field, then click Publish.";
export const MAX_DRAFT_FRAGMENT = 2048;

/** Hard-reject. Bech32 secret prefix is case-insensitive; xprv keeps the exact prefix the GO names. */
export const SECRET_NSEC = new RegExp("nsec" + "1" + "[02-9ac-hj-np-z]{20,}", "i");
export const SECRET_XPRV = /xprv[1-9A-HJ-NP-Za-km-z]{20,}/;

export function containsSecret(value: string): boolean {
  return SECRET_NSEC.test(value) || SECRET_XPRV.test(value);
}

/** NFKD, strip combining marks, lowercase, collapse non [a-z0-9] to "-", trim, cap 64. Empty becomes "stall". */
export function slugifyName(name: string): string {
  const ascii = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  let s = ascii.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (s.length > 64) s = s.slice(0, 64).replace(/-+$/g, "");
  return s || "stall";
}

export interface StallHandoff {
  type: "stall";
  d: string | null;
  name: string;
  offer: string;
  place: string;
  when: string;
  pay: string;
  link: string;
  country: string;
  metro: string;
}

export interface OfferHandoff {
  type: "offer";
  stall: string;
  item: string | null;
  name: string;
  price: string;
  note: string;
  link: string;
  category: string;
  tags: string;
}

export type DraftHandoff = StallHandoff | OfferHandoff;

export type DraftParse =
  | { ok: true; draft: DraftHandoff }
  | { ok: false; reason: "absent" | "too_large" | "secret" | "bad_draft" };

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function b64urlDecode(s: string): string {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = pad + "=".repeat((4 - (pad.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 255;
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function tagsText(v: unknown): string {
  if (Array.isArray(v)) return v.filter((t): t is string => typeof t === "string").join(", ");
  return typeof v === "string" ? v : "";
}

/** Decode `#draft=<base64url>` JSON (`v: 1`, `type: "stall" | "offer"`). Rejects secrets and fragments over 2048 chars. */
export function parseDraftFragment(rawHash: string): DraftParse {
  let hash = rawHash.trim();
  const mark = hash.indexOf("#");
  if (mark >= 0) hash = hash.slice(mark);
  if (hash.length > MAX_DRAFT_FRAGMENT) return { ok: false, reason: "too_large" };
  if (!hash.startsWith("#draft=")) return { ok: false, reason: "absent" };
  const payload = hash.slice("#draft=".length);
  if (!payload || containsSecret(hash) || containsSecret(payload)) return { ok: false, reason: "secret" };
  let json: string;
  try {
    json = b64urlDecode(payload);
  } catch {
    return { ok: false, reason: "bad_draft" };
  }
  if (containsSecret(json)) return { ok: false, reason: "secret" };
  let obj: unknown;
  try {
    obj = JSON.parse(json);
  } catch {
    return { ok: false, reason: "bad_draft" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, reason: "bad_draft" };
  const rec = obj as Record<string, unknown>;
  if (rec.v !== 1 || (rec.type !== "stall" && rec.type !== "offer")) return { ok: false, reason: "bad_draft" };
  if (rec.type === "stall") {
    const country = asString(rec.country).trim().toLowerCase();
    return {
      ok: true,
      draft: {
        type: "stall",
        d: typeof rec.d === "string" && rec.d.trim() ? rec.d.trim().toLowerCase() : null,
        name: asString(rec.name),
        offer: asString(rec.offer),
        place: asString(rec.place),
        when: asString(rec.when),
        pay: asString(rec.pay),
        link: asString(rec.link),
        country,
        metro: country === "us" ? asString(rec.metro).trim().toLowerCase() : "",
      },
    };
  }
  return {
    ok: true,
    draft: {
      type: "offer",
      stall: asString(rec.stall).trim().toLowerCase(),
      item: typeof rec.item === "string" && rec.item.trim() ? rec.item.trim().toLowerCase() : null,
      name: asString(rec.name),
      price: asString(rec.price),
      note: asString(rec.note),
      link: asString(rec.link),
      category: asString(rec.category).trim().toLowerCase(),
      tags: tagsText(rec.tags),
    },
  };
}
