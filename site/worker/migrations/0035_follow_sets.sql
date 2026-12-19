-- SWARM-1: one NIP-51 kind 30000 follow set per (signer, d). id + pubkey columns so visibleSql() applies.
CREATE TABLE IF NOT EXISTS follow_sets (
  pubkey TEXT NOT NULL,
  d TEXT NOT NULL,
  id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  members_json TEXT NOT NULL, -- JSON array of deduplicated 64-hex pubkeys (capped at 200)
  raw_json TEXT NOT NULL,
  relays TEXT NOT NULL,
  PRIMARY KEY (pubkey, d)
);
CREATE INDEX IF NOT EXISTS idx_follow_sets_updated ON follow_sets(created_at DESC);
