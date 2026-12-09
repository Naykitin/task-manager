-- Read-only client link (worker/routes/share.ts): one per client, owner only, Pro.
-- The link itself is never stored: token_hash is SHA-256 of it (looked up on every
-- view), token_enc is the link encrypted with SETTINGS_ENCRYPTION_KEY so the owner
-- can copy it again (NULL when encryption is not configured). Revoking deletes the
-- row. Rows go with their client (routes/clients.ts) and with the account
-- (accountData.ts); D1 does not cascade reliably.
-- Additive: old code ignores the table.
CREATE TABLE IF NOT EXISTS client_links (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id         TEXT NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
  token_hash        TEXT NOT NULL UNIQUE,
  token_enc         TEXT,
  show_money        INTEGER NOT NULL DEFAULT 0 CHECK (show_money IN (0, 1)),
  show_people       INTEGER NOT NULL DEFAULT 0 CHECK (show_people IN (0, 1)),
  show_descriptions INTEGER NOT NULL DEFAULT 0 CHECK (show_descriptions IN (0, 1)),
  expires_at        TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_client_links_account ON client_links(account_id);
