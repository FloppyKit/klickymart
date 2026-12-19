import type { CoreEnricher } from "./enricher.js";
import { agentReadiness } from "./explain.js";
import { canonPay, PAY_ALIASES, PAY_GROUP_NAMES, Q_CATEGORIES } from "./vocab.js";
import { queryTokens } from "./search-terms.js";
import { CATEGORY_MAP } from "./category-map.js";
import { resolveCategory } from "./alternatives.js";
const qCache = new Map<string, string | null>();
const qCategory = (q: string, enricher?: CoreEnricher) => {
  const key = enricher ? "e:" + q : "c:" + q;
  if (!qCache.has(key)) qCache.set(key, /\s|-/.test(q) || resolveCategory(q, enricher) ? resolveCategory(q, enricher) : null);
  return qCache.get(key)!;
};
import type { IndexRow, Snapshot } from "./index-mem.js";
import {
  AR_CODES,
  CAT_CODES,
  PAY_CODES,
  PAY_GROUPS,
  STATUS_VALUES,
  payCodeToBit,
  arCodeToBit,
  catCodeToBit,
} from "./codes.js";
import { V1_CATEGORIES, categoryMatchesRow } from "./category.js";

export const SUB_CODES = ["audio", "computers", "phones", "tv-video", "cameras", "gaming", "wearables", "smart-home", "appliances", "networking", "accessories", "gift-cards", "wholesale"];
const rawCache = new WeakMap<object, Record<string, unknown>>();
function rawOf(row: IndexRow): Record<string, unknown> {
  let r = rawCache.get(row);
  if (!r) { r = JSON.parse(row.raw_json) as Record<string, unknown>; rawCache.set(row, r); }
  return r;
}

export interface QueryParams {
  q?: string;
  status?: string[];
  reachable?: boolean;
  btc?: number | null;
  btc_min?: number;
  btc_any?: boolean;
  pay?: string[];
  pay_all?: string[];
  pay_group?: string;
  scope?: "online" | "instore" | "unscoped" | "any";
  no_ar?: string[];
  ar?: string[];
  ag_min?: number;
  co_min?: number;
  ease_min?: number;
  /** guest=1: drops stores known to require an account, keeps unknown (guest null) after confirmed-guest ones.
   * guest=0: only stores known to require an account. guest_strict (guest=confirmed): only stores CONFIRMED to allow
   * guest checkout (row.guest === 1); unknown and account-required stores are both dropped. */
  guest?: number;
  guest_strict?: boolean;
  tos?: string;
  kyc?: string;
  cat?: string[];
  category?: string;
  /** GO 5.7: finer subcategory (signed `sub`), landed-cost signals */
  sub?: string;
  ship_pre?: number;
  btc_indirect?: number;
  ships_us?: number;
  free_ship_max?: number;
  /** agent-native stores (2026-10-30) */
  agent_native?: number;
  an_cat?: string;
  rail_status?: string;
  bolt11_no_browser?: 1;
  /** ready=1: crawled, and (guest true with co>=2 and no checkout blocker, or verified bolt11_no_browser), and an observed pay method or verified l402/x402 rail. Not a score. */
  ready?: 1;
  protocol?: string[];
  sort?: string[];
  limit?: number;
  cursor?: string;
}

export interface QueryResult {
  total: number;
  count: number;
  next: string | null;
  items: IndexRow[];
  filter_ms: number;
}

const DEFAULT_SORT = ["-btc", "-ag", "d"];
/** Documented /q params (GO-KM-D1-SCANS: the edge cache builds its key from exactly these). */
export const KNOWN_PARAMS = new Set([
  "q", "status", "reachable", "btc", "btc_min", "btc_any", "pay", "pay_all", "pay_group",
  "scope", "no_ar", "ar", "ag_min", "co_min", "ease_min", "guest", "tos", "kyc", "cat", "category",
  "sub", "ship_pre", "ships_us", "btc_indirect", "free_ship_max", "agent_native", "an_cat", "rail_status", "bolt11_no_browser", "ready", "protocol", "sort", "limit", "cursor", "fields", "format",
]);

export function validateQueryParams(searchParams: URLSearchParams, enricher?: CoreEnricher): { ok: true; params: QueryParams } | { ok: false; param: string; message: string } {
  for (const key of searchParams.keys()) {
    if (!KNOWN_PARAMS.has(key)) {
      return { ok: false, param: key, message: `unknown parameter: ${key}` };
    }
  }

  const params: QueryParams = {};

  const q = searchParams.get("q");
  if (q) params.q = q.toLowerCase();

  const status = searchParams.get("status");
  if (status) {
    const parts = status.split(",").map((s) => s.trim());
    for (const s of parts) {
      if (!STATUS_VALUES.includes(s as (typeof STATUS_VALUES)[number])) {
        return { ok: false, param: "status", message: `invalid status: ${s}` };
      }
    }
    params.status = parts;
  }

  const reachable = searchParams.get("reachable");
  if (reachable !== null) {
    if (reachable !== "1" && reachable !== "0") {
      return { ok: false, param: "reachable", message: "reachable must be 0 or 1" };
    }
    params.reachable = reachable === "1";
  }

  const btc = searchParams.get("btc");
  if (btc !== null) {
    if (btc === "null") params.btc = null;
    else {
      const n = parseInt(btc, 10);
      if (Number.isNaN(n) || n < 0 || n > 4) {
        return { ok: false, param: "btc", message: "btc must be 0-4 or null" };
      }
      params.btc = n;
    }
  }

  const btc_min = searchParams.get("btc_min");
  if (btc_min !== null) {
    const n = parseInt(btc_min, 10);
    if (Number.isNaN(n) || n < 0 || n > 4) {
      return { ok: false, param: "btc_min", message: "btc_min must be 0-4" };
    }
    params.btc_min = n;
  }

  const btc_any = searchParams.get("btc_any");
  if (btc_any !== null) {
    if (btc_any !== "1" && btc_any !== "0") {
      return { ok: false, param: "btc_any", message: "btc_any must be 0 or 1" };
    }
    params.btc_any = btc_any === "1";
  }

  const parsePayList = (key: "pay" | "pay_all", raw: string | null): { ok: true; list: string[] } | { ok: false; param: string; message: string } => {
    if (!raw) return { ok: true, list: [] };
    const list = raw.split(",").map((s) => canonPay(s));
    for (const c of list) {
      const base = c.split(":")[0]!;
      const valid = PAY_CODES.includes(base as (typeof PAY_CODES)[number]) || base.startsWith("bnpl") || base.startsWith("oth");
      if (!valid && !PAY_CODES.some((p) => c.startsWith(p))) {
        return { ok: false, param: key, message: `invalid pay code: ${c}; use one of ${PAY_CODES.join(", ")}, a group (${PAY_GROUP_NAMES.join(", ")}) or an alias (${Object.keys(PAY_ALIASES).join(", ")})` };
      }
    }
    return { ok: true, list };
  };

  const pay = searchParams.get("pay");
  if (pay && !pay.includes(",") && pay.trim().toLowerCase() in PAY_GROUPS) {
    params.pay_group = pay;
  } else {
    const payParsed = parsePayList("pay", pay);
    if (!payParsed.ok) return payParsed;
    if (payParsed.list.length) params.pay = payParsed.list;
  }

  const pay_all = searchParams.get("pay_all");
  const payAllParsed = parsePayList("pay_all", pay_all);
  if (!payAllParsed.ok) return payAllParsed;
  if (payAllParsed.list.length) params.pay_all = payAllParsed.list;

  const pay_group = searchParams.get("pay_group");
  if (pay_group) {
    if (!(pay_group in PAY_GROUPS)) {
      return { ok: false, param: "pay_group", message: `invalid pay_group; use bitcoin, lightning, or ecash` };
    }
    params.pay_group = pay_group;
  }

  const scope = searchParams.get("scope") ?? "any";
  if (!["online", "instore", "unscoped", "any"].includes(scope)) {
    return { ok: false, param: "scope", message: "invalid scope" };
  }
  params.scope = scope as QueryParams["scope"];

  const parseArList = (key: "no_ar" | "ar", raw: string | null): { ok: true; list: string[] } | { ok: false; param: string; message: string } => {
    if (!raw) return { ok: true as const, list: [] as string[] };
    const list = raw.split(",").map((s) => canonPay(s));
    for (const c of list) {
      if (!AR_CODES.includes(c as (typeof AR_CODES)[number])) {
        return { ok: false as const, param: key, message: `invalid ar code: ${c}` };
      }
    }
    return { ok: true as const, list };
  };

  const no_ar = parseArList("no_ar", searchParams.get("no_ar"));
  if (!no_ar.ok) return no_ar;
  if (no_ar.list.length) params.no_ar = no_ar.list;

  const ar = parseArList("ar", searchParams.get("ar"));
  if (!ar.ok) return ar;
  if (ar.list.length) params.ar = ar.list;

  for (const [key, field] of [["ag_min", "ag_min"], ["co_min", "co_min"], ["ease_min", "ease_min"]] as const) {
    const v = searchParams.get(key);
    if (v !== null) {
      const n = parseInt(v, 10);
      if (Number.isNaN(n)) return { ok: false, param: key, message: `${key} must be integer` };
      params[field] = n;
    }
  }

  const guest = searchParams.get("guest");
  if (guest !== null) {
    // GO-KM-TIPS-ZERO-R6 B4: guest=confirmed is the strict form (confirmed guest checkout only, guest=true-only).
    if (guest === "confirmed") { params.guest = 1; params.guest_strict = true; }
    else if (guest === "1" || guest === "0") params.guest = parseInt(guest, 10);
    else return { ok: false, param: "guest", message: "guest must be 0 or 1, or confirmed (= guest=true only)" };
  }

  const tos = searchParams.get("tos");
  if (tos) {
    if (!["ok", "bans-automation", "unknown"].includes(tos)) {
      return { ok: false, param: "tos", message: "tos must be ok, bans-automation, or unknown" };
    }
    params.tos = tos;
  }

  const kyc = searchParams.get("kyc");
  if (kyc) params.kyc = kyc;

  const cat = searchParams.get("cat");
  if (cat) {
    const list = cat.split(",").map((s) => s.trim());
    for (const c of list) {
      if (!CAT_CODES.includes(c as (typeof CAT_CODES)[number])) {
        return { ok: false, param: "cat", message: `invalid cat: ${c}` };
      }
    }
    params.cat = list;
  }

  const category = searchParams.get("category");
  if (category) {
    if (!Q_CATEGORIES.includes(category)) {
      return { ok: false, param: "category", message: `category must be one of: ${Q_CATEGORIES.join(", ")}` };
    }
    params.category = category;
  }

  const sub = searchParams.get("sub");
  if (sub) {
    if (!SUB_CODES.includes(sub)) return { ok: false, param: "sub", message: `sub must be one of: ${SUB_CODES.join(", ")}` };
    params.sub = sub;
  }
  for (const key of ["ship_pre", "ships_us", "btc_indirect"] as const) {
    const v = searchParams.get(key);
    if (v !== null) {
      if (v !== "0" && v !== "1") return { ok: false, param: key, message: `${key} must be 0 or 1` };
      params[key] = Number(v);
    }
  }
  const fsm = searchParams.get("free_ship_max");
  if (fsm !== null) {
    const n = Number(fsm);
    if (!Number.isFinite(n) || n < 0) return { ok: false, param: "free_ship_max", message: "free_ship_max must be a number of USD" };
    params.free_ship_max = n;
  }

  const anv = searchParams.get("agent_native");
  if (anv !== null) {
    if (anv !== "0" && anv !== "1") return { ok: false, param: "agent_native", message: "agent_native must be 0 or 1" };
    params.agent_native = Number(anv);
  }
  const anc = searchParams.get("an_cat");
  if (anc) {
    const c = anc.trim().toLowerCase();
    const anCats = enricher?.anCats ?? [];
    const anAlt = enricher?.anAltCategories ?? {};
    if (!anCats.includes(c) && !(c in anAlt)) return { ok: false, param: "an_cat", message: `an_cat must be one of: ${[...anCats, ...Object.keys(anAlt)].join(", ")}` };
    params.an_cat = c;
  }
  const rs = searchParams.get("rail_status");
  if (rs) {
    if (rs !== "verified-402" && rs !== "claimed") return { ok: false, param: "rail_status", message: "rail_status must be verified-402 or claimed" };
    params.rail_status = rs;
  }
  const bnb = searchParams.get("bolt11_no_browser");
  if (bnb !== null) {
    if (bnb !== "1") return { ok: false, param: "bolt11_no_browser", message: "bolt11_no_browser must be 1 (stores where our probe got a bolt11 invoice from a plain HTTP request, never paid)" };
    params.bolt11_no_browser = 1;
  }
  const ready = searchParams.get("ready");
  if (ready !== null) {
    if (ready !== "1") return { ok: false, param: "ready", message: "ready must be 1 (verified checkout-ready or verified no-browser pay; not a score)" };
    params.ready = 1;
  }
  const proto = searchParams.get("protocol");
  if (proto) {
    const ps = proto.toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
    const protos = enricher?.protocols ?? [];
    if (!ps.length || !ps.every((x) => protos.includes(x))) return { ok: false, param: "protocol", message: `protocol must be one or more of ${protos.join(", ")} (comma = all of them); matches declared, present or claimed (see /check protocols.*.status)` };
    params.protocol = ps;
  }

  const sort = searchParams.get("sort");
  params.sort = sort ? sort.split(",").map((s) => s.trim()) : DEFAULT_SORT;

  let limit = 50;
  const limitRaw = searchParams.get("limit");
  if (limitRaw !== null) {
    limit = parseInt(limitRaw, 10);
    if (Number.isNaN(limit) || limit < 1 || limit > 500) {
      return { ok: false, param: "limit", message: "limit must be 1-500" };
    }
  }
  params.limit = limit;

  const cursor = searchParams.get("cursor");
  if (cursor) params.cursor = cursor;

  return { ok: true, params };
}

function payMaskForScope(row: IndexRow, scope: QueryParams["scope"]): number {
  switch (scope) {
    case "online": return row.pay_online;
    case "instore": return row.pay_instore;
    case "unscoped": return row.pay_unscoped;
    default: return row.pay_any;
  }
}

function matches(row: IndexRow, p: QueryParams, enricher?: CoreEnricher): boolean {
  if (p.q) {
    const hay = `${row.d} ${row.name ?? ""}`.toLowerCase();
    if (!hay.includes(p.q)) {
      const qt = queryTokens(p.q);
      const ht = new Set(queryTokens(hay.replace(/\./g, " ")));
      const byWords = qt.length > 0 && qt.every((w) => ht.has(w));
      const qcat = qCategory(p.q, enricher);
      const byCat = qcat !== null && (CATEGORY_MAP.map[row.d] ?? []).includes(qcat);
      if (!byWords && !byCat) return false;
    }
  }

  if (p.reachable) {
    if (row.status !== "crawled" || row.ag === null || row.ag < 1) return false;
  }

  if (p.status?.length) {
    if (!p.status.includes(row.status)) return false;
  }

  if (p.btc !== undefined) {
    if (p.btc === null) {
      if (row.btc !== null) return false;
    } else if (row.btc !== p.btc) return false;
  }

  if (p.btc_min !== undefined) {
    if (row.btc === null || row.btc < p.btc_min) return false;
  }

  if (p.btc_any === true) {
    if (row.btc_any !== 1 && !(row.btc !== null && row.btc > 0)) return false;
  }

  const scope = p.scope ?? "any";
  const payMask = payMaskForScope(row, scope);

  if (p.pay_group) {
    const gm = PAY_GROUPS[p.pay_group]!;
    if ((payMask & gm) === 0) return false;
  }

  if (p.pay?.length) {
    let any = false;
    for (const c of p.pay) {
      if (payMask & payCodeToBit(c)) {
        any = true;
        break;
      }
    }
    if (!any) return false;
  }

  if (p.pay_all?.length) {
    for (const c of p.pay_all) {
      if ((payMask & payCodeToBit(c)) === 0) return false;
    }
  }

  if (p.no_ar?.length) {
    for (const c of p.no_ar) {
      if (row.ar_mask & arCodeToBit(c)) return false;
    }
  }

  if (p.ar?.length) {
    let any = false;
    for (const c of p.ar) {
      if (row.ar_mask & arCodeToBit(c)) {
        any = true;
        break;
      }
    }
    if (!any) return false;
  }

  if (p.ag_min !== undefined) {
    if (row.ag === null || row.ag < p.ag_min) return false;
  }

  if (p.sub || p.ship_pre !== undefined || p.ships_us !== undefined || p.free_ship_max !== undefined || p.btc_indirect !== undefined) {
    const raw = rawOf(row);
    if (p.btc_indirect !== undefined) { const has = Array.isArray(raw.btc_indirect) && (raw.btc_indirect as unknown[]).length > 0; if (has !== (p.btc_indirect === 1)) return false; }
    if (p.sub && !(Array.isArray(raw.sub) && (raw.sub as string[]).includes(p.sub))) return false;
    const ship = (raw.ship ?? {}) as { pre_pay?: boolean | null; ships_us?: boolean | null; free_min_usd?: number | null };
    if (p.ship_pre !== undefined && ship.pre_pay !== (p.ship_pre === 1)) return false;
    if (p.ships_us !== undefined && ship.ships_us !== (p.ships_us === 1)) return false;
    if (p.free_ship_max !== undefined && !(typeof ship.free_min_usd === "number" && ship.free_min_usd <= p.free_ship_max)) return false;
  }

  if (p.co_min !== undefined) {
    if (row.co === null || row.co < p.co_min) return false;
  }

  if (p.ease_min !== undefined) {
    if (row.ease === null || row.ease < p.ease_min) return false;
  }

  if (p.guest !== undefined) {
    // B4: guest=1 matches llms.txt line 56/123: drop stores KNOWN to require an account, keep unknown (null).
    if (p.guest === 1) {
      if (p.guest_strict) { if (row.guest !== 1) return false; }
      else if (row.guest === 0) return false;
    } else if (row.guest !== 0) return false;
  }

  if (p.tos) {
    if (p.tos === "unknown") {
      if (row.tos !== null) return false;
    } else if (row.tos !== p.tos) return false;
  }

  if (p.kyc) {
    if (row.kyc !== p.kyc) return false;
  }

  if (p.cat?.length) {
    let any = false;
    for (const c of p.cat) {
      if (row.cat_mask & catCodeToBit(c)) {
        any = true;
        break;
      }
    }
    if (!any) return false;
  }

  if (p.protocol?.length) { let rw: Record<string, unknown> = {}; try { rw = JSON.parse(row.raw_json ?? "{}"); } catch { /* */ } const fn = enricher?.hasProtocolForRow; if (!fn || !p.protocol.every((k) => fn(row.d, rw, k))) return false; }
  if (p.bolt11_no_browser && enricher?.railCheck?.(row.d)?.bolt11_no_browser.verified !== true) return false;
  if (p.ready === 1) {
    const noBrowser = enricher?.railCheck?.(row.d)?.bolt11_no_browser.verified === true;
    if (!agentReadiness(row, rawOf(row), { no_browser_pay: noBrowser, verified_paid_rail: enricher?.verifiedPaidRail?.(row.d) === true }).ready) return false;
  }
  if (p.agent_native !== undefined || p.an_cat || p.rail_status) {
    const a = enricher?.anOf?.(row.d) ?? null;
    if (p.agent_native !== undefined && (a !== null) !== (p.agent_native === 1)) return false;
    const anAlt = enricher?.anAltCategories ?? {};
    if (p.an_cat && !(a && (a.an_cat === p.an_cat || (anAlt[p.an_cat] ?? []).includes(a.an_cat)))) return false;
    if (p.rail_status && !(a && a.label === p.rail_status)) return false;
  }

  if (p.category) {
    if ((V1_CATEGORIES as readonly string[]).includes(p.category)) { if (!categoryMatchesRow(p.category as (typeof V1_CATEGORIES)[number], row)) return false; }
    else if (!(CATEGORY_MAP.map[row.d] ?? []).includes(p.category)) return false;
  }

  return true;
}

function sortKey(row: IndexRow, field: string): number | string | null {
  const desc = field.startsWith("-");
  const f = desc ? field.slice(1) : field;
  let val: number | string | null;
  switch (f) {
    case "d": val = row.d; break;
    case "name": val = row.name ?? ""; break;
    case "btc": val = row.btc; break;
    case "ag": val = row.ag; break;
    case "co": val = row.co; break;
    case "guest": val = row.guest; break;
    case "ease": val = row.ease; break;
    case "ts": val = row.ts; break;
    case "status": val = row.status_code; break;
    default: val = row.d;
  }
  return val;
}

function compareRows(a: IndexRow, b: IndexRow, sortFields: string[]): number {
  for (const field of sortFields) {
    const desc = field.startsWith("-");
    const f = desc ? field.slice(1) : field;
    let av = sortKey(a, field);
    let bv = sortKey(b, field);
    if (typeof av === "number" || av === null) {
      if (av === null && bv === null) continue;
      if (av === null) return 1;
      if (bv === null) return -1;
      const diff = (av as number) - (bv as number);
      if (diff !== 0) return desc ? -diff : diff;
    } else {
      const diff = String(av).localeCompare(String(bv));
      if (diff !== 0) return desc ? -diff : diff;
    }
  }
  return a.d.localeCompare(b.d);
}

function encodeCursor(offset: number): string {
  return btoa(String(offset));
}

function decodeCursor(cursor: string): number | null {
  try {
    const n = parseInt(atob(cursor), 10);
    return Number.isNaN(n) ? null : n;
  } catch {
    return null;
  }
}

export function querySnapshot(snap: Snapshot, params: QueryParams, enricher?: CoreEnricher): QueryResult {
  const t0 = performance.now();
  const matched: IndexRow[] = [];
  for (const row of snap.rows) {
    if (matches(row, params, enricher)) matched.push(row);
  }

  // B4: with guest=1 the kept-but-unknown stores (guest null) rank after the ones known to allow guest checkout.
  const sortFields = params.guest === 1 ? ["-guest", ...(params.sort ?? DEFAULT_SORT)] : (params.sort ?? DEFAULT_SORT);
  matched.sort((a, b) => compareRows(a, b, sortFields));

  const total = matched.length;
  let offset = 0;
  if (params.cursor) {
    const decoded = decodeCursor(params.cursor);
    if (decoded !== null) offset = decoded;
  }

  const limit = params.limit ?? 50;
  const page = matched.slice(offset, offset + limit);
  const nextOffset = offset + limit;
  const next = nextOffset < total ? encodeCursor(nextOffset) : null;
  const filter_ms = performance.now() - t0;

  return {
    total,
    count: page.length,
    next,
    items: page,
    filter_ms,
  };
}

