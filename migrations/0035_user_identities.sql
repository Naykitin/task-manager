-- "Continue with Google" (worker/routes/google.ts, GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET):
-- which external sign-in (provider + its stable subject id, Google's `sub`) opens which
-- login. One identity per provider per login. `email` is the provider's address at link
-- time (shown in Settings; it may differ from the login's email when linked while signed
-- in). Per-login rows: deleted with the login (accountData.ts deleteWholeAccount,
-- members.ts removeMemberLogin) and exported with it.
-- Additive: old code ignores the table.
CREATE TABLE IF NOT EXISTS user_identities (
  provider   TEXT NOT NULL CHECK (provider IN ('google')),
  subject    TEXT NOT NULL,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (provider, subject)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id, provider);

-- When the person really signed in on this session (password or Google), as opposed to
-- a session handed over after "sign out everywhere". A login without a password confirms
-- account deletion by having signed in within the last minutes (auth.ts sessionIsRecent).
-- NULL (sessions made before this): not recent.
ALTER TABLE sessions ADD COLUMN signed_in_at TEXT;
