/**
 * GO-KM-TAGS: the one closed category list for person-posted offers (kind 30421) and the one tag split.
 *
 * The list below is a flat shelf list chosen for this cook, in the shape of Craigslist sections: it is not Craigslist's
 * list and it is not an Amazon or eBay tree. `other` is last on purpose. Nothing is added to or dropped from it, and it
 * is a constant here: it is never fetched at request time.
 *
 * A category and a tag are cheap to claim, so they are not trust, not a score and not a rank. They only hide rows on
 * `/local/items`; they never reorder them.
 */

/** The 31 shelf slugs and their labels, in display order. `other` is last on purpose. */
export const CATEGORIES: ReadonlyArray<readonly [string, string]> = [
  ["antiques", "Antiques"],
  ["appliances", "Appliances"],
  ["baby", "Baby"],
  ["beauty", "Beauty"],
  ["bikes", "Bikes"],
  ["books", "Books"],
  ["cars", "Cars"],
  ["clothes", "Clothes"],
  ["collectibles", "Collectibles"],
  ["computers", "Computers"],
  ["creative", "Creative"],
  ["electronics", "Electronics"],
  ["events", "Events"],
  ["farm", "Farm"],
  ["furniture", "Furniture"],
  ["games", "Games"],
  ["health", "Health"],
  ["household", "Household"],
  ["jewelry", "Jewelry"],
  ["labor", "Labor"],
  ["lessons", "Lessons"],
  ["music", "Music"],
  ["pets", "Pets"],
  ["phones", "Phones"],
  ["photo", "Photo"],
  ["repair", "Repair"],
  ["sporting", "Sporting"],
  ["tickets", "Tickets"],
  ["tools", "Tools"],
  ["toys", "Toys"],
  ["other", "Other"],
];

const CATEGORY_SLUGS: ReadonlySet<string> = new Set(CATEGORIES.map(([slug]) => slug));
const CATEGORY_LABELS: ReadonlyMap<string, string> = new Map(CATEGORIES);

/** `A-Z` or `a-z` on the closed list, stored lowercase. Nothing is trimmed: `" toys"` and `"toys "` are not on the
 *  list, so the caller decides whether that is a rejection (`bad_category`) or no category pick at all. */
export function normalizeCategory(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.toLowerCase();
  return CATEGORY_SLUGS.has(slug) ? slug : null;
}

/** The English label of a stored category slug, or null when there is no slug on the list. Never guesses. */
export function categoryLabel(slug: string | null | undefined): string | null {
  if (typeof slug !== "string") return null;
  return CATEGORY_LABELS.get(slug) ?? null;
}

/** One tag split, used for a signed `tags` value and for a `tag` query param: lowercase, split on every run of
 *  characters that are not ASCII letters or digits, keep a token of length 2 through 32, drop a shorter token, a longer
 *  token and a duplicate, keep the first-seen order. `near-mint` becomes `near` and `mint`; `t-shirt` becomes `shirt`;
 *  `a` is dropped. A token is never truncated to 32: a longer one is dropped. */
export function splitTags(raw: string): string[] {
  const out: string[] = [];
  for (const token of raw.toLowerCase().split(/[^a-z0-9]+/)) {
    if (token.length < 2 || token.length > 32) continue;
    if (out.includes(token)) continue;
    out.push(token);
  }
  return out;
}

/** The signed `tags` value: omitted, JSON null, `""` and `[]` mean no tags. A string is split into words; an array is
 *  split per string element and a non-string element is dropped; any other type is `bad_tags`. A tag that fails the
 *  split is dropped and the offer still posts: only a type error rejects it. */
export function parseOfferTags(raw: unknown): { ok: true; tags: string[] } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, tags: [] };
  if (typeof raw === "string") return { ok: true, tags: splitTags(raw) }; // split into words, then 2-32 each
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const el of raw) {
      if (typeof el !== "string") continue;
      // Each array element is one token: a shorter one and a longer one is dropped whole, then it is split (so
      // "near-mint" still becomes near, mint and "t-shirt" becomes shirt). A token is never truncated to 32.
      const lower = el.toLowerCase();
      if (lower.length < 2 || lower.length > 32) continue;
      for (const token of splitTags(lower)) if (!out.includes(token)) out.push(token);
    }
    return { ok: true, tags: out };
  }
  return { ok: false };
}

/** Every `tag` query value, each split with the same rule, ANDed into one duplicate-free first-seen list. A value that
 *  yields no valid word is ignored: zero valid tags means no tag clause at all. */
export function queryTags(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    for (const token of splitTags(v)) if (!out.includes(token)) out.push(token);
  }
  return out;
}
