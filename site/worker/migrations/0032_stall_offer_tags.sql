-- GO-KM-TAGS: one category from the closed shelf list in worker/src/categories.ts, plus the optional tags, on a
-- person-posted offer (kind 30421). Both are cheap to claim, so they are not trust, not a score and not a rank: they
-- only hide rows on /local/items and never reorder them. `tags` is a JSON array of the kept words, or null when there
-- are none. `category` stays null on an offer stored before this migration: nothing is backfilled, and an offer with no
-- category is still a stored offer. The index is for the /local/items filter (category, then the one allowed order),
-- not for a rank.
ALTER TABLE stall_offers ADD COLUMN category TEXT;
ALTER TABLE stall_offers ADD COLUMN tags TEXT;
CREATE INDEX IF NOT EXISTS idx_so_cat ON stall_offers (category, created_at DESC, id);
