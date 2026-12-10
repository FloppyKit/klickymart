/** Follows-first, then newest. Filters hide rows and never reorder. No score. */

export const MAX_FUTURE_SKEW_S = 600;

export interface Orderable {
  pubkey: string;
  created_at: number;
  id?: string;
  score?: number;
}

export function isFutureSkewed(createdAt: number, nowS = Math.floor(Date.now() / 1000)): boolean {
  return !Number.isInteger(createdAt) || createdAt > nowS + MAX_FUTURE_SKEW_S;
}

export function orderFollowsFirst<T extends Orderable>(items: readonly T[], follows: ReadonlySet<string>): T[] {
  return [...items].sort((a, b) => {
    const af = follows.has(a.pubkey.toLowerCase()) || follows.has(a.pubkey) ? 0 : 1;
    const bf = follows.has(b.pubkey.toLowerCase()) || follows.has(b.pubkey) ? 0 : 1;
    if (af !== bf) return af - bf;
    if (a.created_at !== b.created_at) return b.created_at - a.created_at;
    return (a.id ?? "").localeCompare(b.id ?? "");
  });
}

/** Apply a predicate without changing the relative order of survivors. */
export function filterOnly<T>(items: readonly T[], pred: (item: T) => boolean): T[] {
  return items.filter(pred);
}

export function areaMatches(country: string, metro: string | null, wantCountry: string, wantMetro: string): boolean {
  if (wantCountry && country !== wantCountry) return false;
  if (wantMetro && (country !== "us" || metro !== wantMetro)) return false;
  return true;
}
