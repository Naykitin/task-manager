-- What the operator did through scripts/admin (lookups, deletions on request).
-- Ids only: no email or content, so it can outlive the accounts it mentions.
CREATE TABLE IF NOT EXISTS admin_audit (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  action    TEXT NOT NULL,
  target_id TEXT,
  detail    TEXT
);
