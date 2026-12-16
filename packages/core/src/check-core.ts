import type { Snapshot } from "./index-mem.js";
import { checkExtras, checkoutKnown, checkoutOf, deriveVerdict, storeFacts } from "./explain.js";
import { parseRaw, rowToCompact } from "./records-api.js";
import type { CoreEnricher } from "./enricher.js";

export type CoreVerdict =
  | "reachable"
  | "checkout-blocked"
  | "agents-not-welcome"
  | "blocked-tos"
  | "error"
  | "not-in-index";

export const PAY_NOT_OBSERVED =
  "payment methods not observed: our crawl did not read this store's payment options (for example the checkout asks for an address before showing them). An empty pay list here means unknown, not none.";

export function payNotObserved(raw: Record<string, unknown>): boolean {
  const empty = (k: string) => !Array.isArray(raw[k]) || (raw[k] as unknown[]).length === 0;
  return empty("pay") && empty("pay_online") && empty("pay_instore") && empty("pay_unscoped") && !raw.pay_src;
}

export function normalizeDomainInput(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z]+:\/\//, "").split(/[/?#]/)[0]!.replace(/:\d+$/, "").replace(/\.$/, "");
  if (!/^[a-z0-9.-]{1,253}$/.test(s) || !s.includes(".")) return null;
  return s;
}

function findRowByDomain(snap: Snapshot, d: string) {
  const candidates = [d, d.startsWith("www.") ? d.slice(4) : `www.${d}`];
  const exact = snap.rows.find((r) => candidates.includes(r.d));
  if (exact) return exact;
  const parts = d.split(".");
  if (parts.length > 2) {
    const parent = parts.slice(-2).join(".");
    return snap.rows.find((r) => r.d === parent || r.d === `www.${parent}`) ?? null;
  }
  return null;
}

/** Portable, index-only domain check. Never triggers a live crawl. */
export function checkDomainCore(
  snap: Snapshot,
  input: string,
  origin: string,
  enricher?: CoreEnricher,
): { ok: true; body: Record<string, unknown> } | { ok: false; message: string } {
  const d = normalizeDomainInput(input);
  if (!d) return { ok: false, message: "domain must be a hostname like example.com" };
  const candidates = [d, d.startsWith("www.") ? d.slice(4) : `www.${d}`];
  const row = findRowByDomain(snap, d);
  if (!row) {
    return {
      ok: true,
      body: {
        domain: d,
        verdict: "not-in-index" as CoreVerdict,
        message: "not in index yet",
        live_crawl: false,
      },
    };
  }
  const raw = parseRaw(row.raw_json);
  const c = rowToCompact(row, origin, enricher);
  const dv = deriveVerdict(row, raw);
  const evu = Array.isArray(raw.evu) ? (raw.evu as string[]) : [];
  const anw = raw.anw as { url?: string } | null | undefined;
  const evidence = evu[0] ?? anw?.url ?? (typeof raw.tos_url === "string" ? raw.tos_url : null);
  const an = enricher?.anJson?.(row.d) ?? null;

  return {
    ok: true,
    body: {
      domain: row.d,
      ...(row.d !== d && row.d !== candidates[1]
        ? { requested: d, matched_via: `${d} -> ${row.d} (same registrable domain)` }
        : {}),
      ...(payNotObserved(raw) ? { pay_note: PAY_NOT_OBSERVED } : {}),
      verdict: dv.verdict,
      pages_reachable: dv.pages_reachable,
      verdict_reason: dv.verdict_reason,
      checkout_known: checkoutKnown(row, raw),
      primary_reason: dv.primary_reason,
      status: row.status,
      ...storeFacts(row),
      ...checkExtras(row, raw),
      checkout_depth: checkoutOf(row, raw),
      steps: checkoutOf(row, raw).steps,
      steps_count: checkoutOf(row, raw).steps_count,
      pay: c.pay,
      btc_grade: row.btc,
      btc_any: row.btc_any === null ? null : row.btc_any === 1,
      btc_indirect: (raw.btc_indirect as unknown[] | undefined) ?? null,
      btc_grade_range: (raw.btc_grade_range as string | undefined) ?? null,
      btc_grade_reason: (raw.btc_grade_reason as string | undefined) ?? null,
      record_ts: row.ts,
      record_time: new Date(row.ts * 1000).toISOString(),
      evidence,
      record: `${origin}/records/${encodeURIComponent(row.d)}`,
      live_crawl: false,
      ...(an ? { agent_native: an } : {}),
    },
  };
}
