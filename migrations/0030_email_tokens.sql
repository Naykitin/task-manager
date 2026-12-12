-- Email flows (EMAIL_FLOWS, worker/routes/email.ts): password reset and email
-- verification links. A link is a random token sent by email; only its SHA-256 is
-- stored (token_hash), so a database copy cannot be used to reset a password. Each
-- token is single-use (consumed with DELETE ... RETURNING) and short-lived
-- (expires_at). Rows of a login are deleted with it (accountData.ts, members.ts);
-- they are credentials, so exports leave them out (like sessions' ids, oauth_codes).
-- users.email_verified_at: when the login proved it reads its mailbox (a verify link
-- or a password reset); NULL = not yet. Nothing is blocked on it yet.
-- Additive: old code ignores the table and the column.
ALTER TABLE users ADD COLUMN email_verified_at TEXT;

CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('reset', 'verify')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(user_id, purpose);
