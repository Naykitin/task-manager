-- Browser sessions as rows, so signing out really ends one (the JWT carries the row id
-- as `sid`; a session whose row is gone or revoked is refused) and Settings can list
-- the signed-in devices. Rows of a login are deleted with it (accountData.ts,
-- members.ts); expired and revoked rows are pruned when a new session starts.
-- Additive: old code ignores the table (and still accepts tokens without sid).
CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT,
  user_agent   TEXT, -- first 200 characters, to tell devices apart in Settings
  revoked_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
