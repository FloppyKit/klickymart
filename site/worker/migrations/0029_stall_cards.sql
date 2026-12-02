-- GO-KM-STALL: the thin in-person stall card (kind 30420) and the viewer's own kind-3 follow list.
-- Free to post and free to read; KlickyMart holds no keys and no funds and never sees an nsec. One card per (pubkey, d):
-- a higher created_at replaces the stored card, an equal created_at keeps the stored id, a lower created_at does not
-- replace, and the same event id is idempotent. A stall is never written into site_records and never takes a merchant
-- domain in nostr_events.d (that column stays null for a stall).
CREATE TABLE IF NOT EXISTS stall_cards (
  pubkey TEXT NOT NULL,
  d TEXT NOT NULL,               -- the author's own slug, 1-64 chars [a-z0-9-]
  id TEXT NOT NULL,              -- the signed event id
  created_at INTEGER NOT NULL,
  raw_json TEXT NOT NULL,        -- the whole signed event as received
  PRIMARY KEY (pubkey, d)
);
CREATE INDEX IF NOT EXISTS idx_sc_created ON stall_cards (created_at DESC, id);
-- One row per signer: the p tags of one signed kind 3, newest created_at wins. This list is not a rank.
CREATE TABLE IF NOT EXISTS stall_follows (
  pubkey TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  followed_json TEXT NOT NULL    -- JSON array of the p tag pubkeys (64-hex)
);
