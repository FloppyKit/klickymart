-- GO-KM-UTILITY-3: private crawl-demand queue. Bare domain + reason + counts only.
-- No search text, no IP, no note, no user id. Never a ranking or trust input.
CREATE TABLE IF NOT EXISTS demand_domains (
  domain TEXT PRIMARY KEY,
  reason TEXT NOT NULL,          -- 'not-in-index' | 'shallow-checkout' | 'stale-report:<blocker>'
  hits INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' -- 'pending' | 'crawled' | 'ignored'
);
CREATE INDEX IF NOT EXISTS idx_dd_state_hits ON demand_domains(state, hits DESC, last_seen_at DESC);
