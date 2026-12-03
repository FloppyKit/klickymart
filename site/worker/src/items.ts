/**
 * GO-KM-TAGS: the `/local/items` pile. It is the stored kind 30421 offers joined to the author's stored stall card, and
 * the viewer's own pick of one category and any tags plus the area already stored on the stall. Every part they name has
 * to match (AND). A category and a tag are cheap to claim, so this is a view filter: it hides rows and never reorders
 * them. The only order stays "the people this viewer follows first, then everyone else; inside each group newest
 * created_at first, event id ascending on a tie". Price is never a sort key, and there is no score, rank or tip here.
 *
 * The pile is offer rows: a stall with two matching offers appears twice, once per offer, and a stall with no offer is
 * absent. This is not `GET /offers` and it is not the crawled shop map.
 */
import { areaPick } from "./areas";
import { normalizeCategory, queryTags } from "./categories";
import { STALL_LIMITS, viewerKey } from "./stall";

/** The pick that was applied, as the JSON `filter` block reports it. `categoryMiss` is true only when a `category`
 *  param was present and not on the closed list: that shows nothing instead of the whole pile. */
export interface ItemFilter {
  category: string | null;
  tags: string[];
  country: string | null;
  metro: string | null;
  categoryMiss: boolean;
}

/** `category`, repeatable `tag`, `country` and `metro`, normalized exactly as a post is: `category` by case then
 *  membership (no trim), every `tag` value by the one tag split, and the area by the same rules as `GET /local`. An
 *  unknown value is never a 400: it is no pick, except an unknown category, which is a miss that hides every row. */
export function itemFilter(params: URLSearchParams): ItemFilter {
  const rawCategory = params.get("category");
  const category = normalizeCategory(rawCategory);
  const area = areaPick(params.get("country"), params.get("metro"));
  return {
    category,
    tags: queryTags(params.getAll("tag")),
    country: area.country,
    metro: area.metro,
    categoryMiss: rawCategory !== null && category === null,
  };
}

/** True when the pick hides anything at all: the empty sentence then says "No items in this pile." */
export const isItemFilterOn = (f: ItemFilter): boolean =>
  f.categoryMiss || f.category !== null || f.tags.length > 0 || f.country !== null;

/** The stall a row sits on: the parent card's stored fields. No id, no rank, no badge. */
export interface ItemStall {
  d: string;
  name: string;
  offer: string;
  place: string;
  when: string;
  pay: string;
  link: string | null;
  country: string | null;
  metro: string | null;
}

/** One row of the pile: the offer, its category and tags, and the stall it sits on. */
export interface LocalItem {
  id: string;
  pubkey: string;
  d: string;
  stall_d: string;
  name: string;
  price: string;
  note: string | null;
  link: string | null;
  category: string | null;
  tags: string[];
  created_at: number;
  stall: ItemStall;
}

export interface ItemList {
  items: LocalItem[];
  followsLoaded: boolean;
  viewer: string | null;
}

interface Row {
  id: string;
  pubkey: string;
  d: string;
  stall_d: string;
  created_at: number;
  raw_json: string;
  category: string | null;
  tags: string | null;
  card_raw: string;
  card_country: string | null;
  card_metro: string | null;
}

/** The signed content object of a stored event, or null when the row cannot be read. */
function contentOf(raw: string): Record<string, unknown> | null {
  try {
    const ev = JSON.parse(raw) as { content?: unknown };
    const c = JSON.parse(String(ev.content));
    if (!c || typeof c !== "object" || Array.isArray(c)) return null;
    return c as Record<string, unknown>;
  } catch { return null; }
}

function tagsOf(raw: string | null): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const a = JSON.parse(raw) as unknown;
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}

/** One offer row. The offer fields come out of the signed event we kept; the category and the tags are the stored
 *  columns, so an offer stored before the migration is still a row (category null, tags []). `parseOfferEvent` is never
 *  run on the way out. */
function itemFromRow(r: Row): LocalItem {
  const offer = contentOf(r.raw_json) ?? {};
  const card = contentOf(r.card_raw) ?? {};
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    id: r.id,
    pubkey: r.pubkey,
    d: r.d,
    stall_d: r.stall_d,
    name: text(offer.name),
    price: text(offer.price),
    note: typeof offer.note === "string" && offer.note ? offer.note : null,
    link: typeof offer.link === "string" && offer.link ? offer.link : null,
    category: typeof r.category === "string" && r.category ? r.category : null,
    tags: tagsOf(r.tags),
    created_at: r.created_at,
    stall: {
      d: r.stall_d,
      name: text(card.name),
      offer: text(card.offer),
      place: text(card.place),
      when: text(card.when),
      pay: text(card.pay),
      link: typeof card.link === "string" && card.link ? card.link : null,
      country: typeof r.card_country === "string" && r.card_country ? r.card_country : null,
      metro: typeof r.card_metro === "string" && r.card_metro ? r.card_metro : null,
    },
  };
}

/**
 * The pile, in the one order the GO allows: followed offer authors first (when the viewer has a stored kind 3), then
 * newest created_at first with the event id ascending as the tie-break, capped at the page cap. Category, tags and area
 * are AND clauses applied before the cap and in both follow bands, with bound values only (never `IN (?,?,...)`).
 *
 * If a query that includes the new clauses throws, it is retried once without category, tags and area (follows still
 * applied when that part works): a broken clause must never become an empty pile. A query that succeeds with zero rows
 * is a real empty pile.
 */
export async function listLocalItems(db: D1Database | undefined, viewerRaw: string | null | undefined, filter: ItemFilter): Promise<ItemList> {
  const viewer = viewerKey(viewerRaw);
  if (!db) return { items: [], followsLoaded: false, viewer };
  let followed: string[] = [];
  let followsLoaded = false;
  if (viewer) {
    try {
      const row = await db.prepare("SELECT followed_json FROM stall_follows WHERE pubkey = ?").bind(viewer).first<{ followed_json: string }>();
      if (row) {
        followsLoaded = true;
        try {
          const a = JSON.parse(row.followed_json) as unknown;
          if (Array.isArray(a)) followed = a.filter((x): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x));
        } catch { /* a malformed stored list is an empty list, never a rank */ }
      }
    } catch { /* migration pending */ }
  }
  // A category that is not on the list is a miss: an empty pile, and the pile read is not run at all (it is not the
  // whole pile either). The follow list is still reported so the page does not claim follows are missing.
  if (filter.categoryMiss) return { items: [], followsLoaded, viewer };
  const cap = STALL_LIMITS.pageCap;
  // An offer with no stored stall does not appear: the join is the stall it sits on.
  const sql = `SELECT o.id, o.pubkey, o.d, o.stall_d, o.created_at, o.raw_json, o.category, o.tags,
      c.raw_json AS card_raw, c.country AS card_country, c.metro AS card_metro
    FROM stall_offers o JOIN stall_cards c ON o.pubkey = c.pubkey AND o.stall_d = c.d`;
  const order = "ORDER BY o.created_at DESC, o.id ASC";
  const clauseWhere: string[] = [];
  const clauseBinds: string[] = [];
  if (filter.category) {
    clauseWhere.push("o.category = ?");
    clauseBinds.push(filter.category);
  }
  // Tags are AND: every applied tag has to be in the stored JSON array.
  for (const tag of filter.tags) {
    clauseWhere.push("EXISTS (SELECT 1 FROM json_each(COALESCE(o.tags, '[]')) jt WHERE jt.value = ?)");
    clauseBinds.push(tag);
  }
  // The area is the parent stall card, with the same country and metro rules as GET /local.
  if (filter.country) {
    clauseWhere.push("c.country = ?");
    clauseBinds.push(filter.country);
    if (filter.metro) {
      clauseWhere.push("c.metro = ?");
      clauseBinds.push(filter.metro);
    }
  }
  const where = (band: string | null, withClauses: boolean): string => {
    const parts: string[] = [];
    if (band) parts.push(band);
    if (withClauses) parts.push(...clauseWhere);
    return parts.length ? ` WHERE ${parts.join(" AND ")}` : "";
  };
  const binds = (band: string[], withClauses: boolean): string[] => (withClauses ? [...band, ...clauseBinds] : band);
  const newest = (withClauses: boolean) =>
    db.prepare(`${sql}${where(null, withClauses)} ${order} LIMIT ${cap}`).bind(...binds([], withClauses)).all<Row>();
  const read = async (withClauses: boolean): Promise<Row[]> => {
    if (followsLoaded && followed.length) {
      const list = JSON.stringify(followed);
      const band1 = await db.prepare(`${sql}${where("o.pubkey IN (SELECT value FROM json_each(?))", withClauses)} ${order} LIMIT ${cap}`)
        .bind(...binds([list], withClauses)).all<Row>();
      const band2 = await db.prepare(`${sql}${where("o.pubkey NOT IN (SELECT value FROM json_each(?))", withClauses)} ${order} LIMIT ${cap}`)
        .bind(...binds([list], withClauses)).all<Row>();
      return [...(band1.results ?? []), ...(band2.results ?? [])];
    }
    return (await newest(withClauses)).results ?? [];
  };
  const rows: Row[] = [];
  try {
    rows.push(...(await read(true)));
  } catch {
    // The category, tag or area clause failed, not the pile. Retry once without it (follows still applied when they work).
    try {
      rows.push(...(await read(false)));
    } catch {
      // A failed band query must not hide the pile either. Newest-first is the same order as a viewer with no list.
      followsLoaded = false;
      try {
        rows.push(...((await newest(false)).results ?? []));
      } catch { /* migration pending: an empty pile, not an error */ }
    }
  }
  const items: LocalItem[] = [];
  for (const r of rows) {
    items.push(itemFromRow(r));
    if (items.length >= cap) break;
  }
  return { items, followsLoaded, viewer };
}
