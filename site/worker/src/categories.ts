/**
 * GO-KM-TAGS: the one closed category list for person-posted offers (kind 30421) and the one tag split.
 *
 * The list is the Kansas City Craigslist for-sale names, then the services names that are not already on that list
 * (2026-12-03). farm+garden and household are one shelf each. other is last: the leftover shelf for a good or a
 * service that matches none of those names. It is not an Amazon or eBay tree. Nothing is fetched at request time.
 *
 * A category and a tag are cheap to claim, so they are not trust, not a score and not a rank. They only hide rows on
 * `/local/items`; they never reorder them.
 */

/** The Kansas City Craigslist for-sale names, then the services names that are not already in that list.
 *  farm+garden and household are on both Craigslist columns and are one shelf each. other is last and is not a
 *  Craigslist name. A slug uses a hyphen where the name has a space, a plus, or a slash. The label is the
 *  Craigslist wording, except other, whose label is other. */
export const CATEGORIES: ReadonlyArray<readonly [string, string]> = [
  ["antiques", "antiques"],
  ["appliances", "appliances"],
  ["arts-crafts", "arts+crafts"],
  ["atv-utv-sno", "atv/utv/sno"],
  ["auto-parts", "auto parts"],
  ["aviation", "aviation"],
  ["baby-kid", "baby+kid"],
  ["barter", "barter"],
  ["beauty-hlth", "beauty+hlth"],
  ["bike-parts", "bike parts"],
  ["bikes", "bikes"],
  ["boat-parts", "boat parts"],
  ["boats", "boats"],
  ["books", "books"],
  ["business", "business"],
  ["cars-trucks", "cars+trucks"],
  ["cds-dvd-vhs", "cds/dvd/vhs"],
  ["cell-phones", "cell phones"],
  ["clothes-acc", "clothes+acc"],
  ["collectibles", "collectibles"],
  ["computer-parts", "computer parts"],
  ["computers", "computers"],
  ["electronics", "electronics"],
  ["farm-garden", "farm+garden"],
  ["free", "free"],
  ["furniture", "furniture"],
  ["garage-sale", "garage sale"],
  ["general", "general"],
  ["heavy-equip", "heavy equip"],
  ["household", "household"],
  ["jewelry", "jewelry"],
  ["materials", "materials"],
  ["motorcycle-parts", "motorcycle parts"],
  ["motorcycles", "motorcycles"],
  ["music-instr", "music instr"],
  ["photo-video", "photo+video"],
  ["rvs-camp", "rvs+camp"],
  ["sporting", "sporting"],
  ["tickets", "tickets"],
  ["tools", "tools"],
  ["toys-games", "toys+games"],
  ["trailers", "trailers"],
  ["video-gaming", "video gaming"],
  ["wanted", "wanted"],
  ["wheels-tires", "wheels+tires"],
  ["automotive", "automotive"],
  ["beauty", "beauty"],
  ["cell-mobile", "cell/mobile"],
  ["computer", "computer"],
  ["creative", "creative"],
  ["cycle", "cycle"],
  ["event", "event"],
  ["financial", "financial"],
  ["health-well", "health/well"],
  ["labor-move", "labor/move"],
  ["legal", "legal"],
  ["lessons", "lessons"],
  ["marine", "marine"],
  ["pet", "pet"],
  ["real-estate", "real estate"],
  ["skilled-trade", "skilled trade"],
  ["sm-biz-ads", "sm biz ads"],
  ["travel-vac", "travel/vac"],
  ["write-ed-tran", "write/ed/tran"],
  ["other", "other"],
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
