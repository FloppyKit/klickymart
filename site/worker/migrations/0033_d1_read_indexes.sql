-- 2026-12-15 D1 read spike: daily relay ingest full-scanned tombstones
-- (SELECT COUNT(DISTINCT deletion_id) AS n FROM tombstones WHERE pubkey = ? AND deleted_at > ?; 2.78M rows/7d)
-- and site_records (DELETE FROM site_records WHERE id = ?; 1.32M rows/7d). Idempotent covers for those predicates.
CREATE INDEX IF NOT EXISTS i_tombstones_pk_at ON tombstones(pubkey, deleted_at);
CREATE INDEX IF NOT EXISTS i_site_records_id ON site_records(id);
