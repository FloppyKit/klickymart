-- GO-KM-OFFER: a person-posted offer on that person's own stall card (kind 30421, addressable).
-- Free to post and free to read; KlickyMart holds no keys and no funds and never sees an nsec. One offer per (pubkey, d):
-- a higher created_at replaces the stored offer (and may move it to another of the author's own stall cards), an equal
-- created_at keeps the stored id, a lower created_at does not replace, and the same event id is idempotent. An offer is
-- never written into site_records, and an item slug never takes a merchant domain in nostr_events.d (that column stays
-- null for an offer). Price is stored as the text that was signed: it is never parsed, converted or sorted by.
CREATE TABLE IF NOT EXISTS stall_offers (
  pubkey TEXT NOT NULL,
  d TEXT NOT NULL,               -- the item slug, 1-64 chars [a-z0-9-]; unique per author
  stall_d TEXT NOT NULL,         -- the author's own stall card slug (same pubkey); a tag 30420:<pubkey>:<stall_d>
  id TEXT NOT NULL,              -- the signed event id
  created_at INTEGER NOT NULL,
  raw_json TEXT NOT NULL,        -- the whole signed event as received
  PRIMARY KEY (pubkey, d)
);
-- One card's offers read newest first; an offer is not a rank and this index is not one either.
CREATE INDEX IF NOT EXISTS idx_so_card ON stall_offers (pubkey, stall_d, created_at, id);
