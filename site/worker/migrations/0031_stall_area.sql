-- GO-KM-AREA: the area of a stall card, as two stored columns. `country` is an ISO 3166-1 alpha-2 code from the closed
-- list in worker/src/areas.ts and is required on a new card; `metro` is a slug from the closed US metro list and is only
-- ever set when `country` is 'us'. Both stay null on a card stored before this migration: nothing is backfilled, and a
-- card's `place` text is never parsed into either column. The index is for the wall's area filter (country, metro, then
-- the one allowed order), not for a rank.
ALTER TABLE stall_cards ADD COLUMN country TEXT;
ALTER TABLE stall_cards ADD COLUMN metro TEXT;
CREATE INDEX IF NOT EXISTS idx_sc_area ON stall_cards (country, metro, created_at DESC, id);
