-- Roles inside an account: owner / member / viewer.
--   account_id IS NULL        -> owner (role stays NULL)
--   role = 'member'           -> full access to the account's data, no destructive
--                                client/board admin; money only if members_see_money
--   role = 'viewer'           -> read-only, limited to viewer_scope:
--                                'all' = every board, 'selected' = boards of the
--                                clients listed in viewer_clients (strict: an empty
--                                list sees nothing, boards without a client are
--                                visible only with scope 'all')
-- Everything is read from the database on each request, so a role change
-- takes effect immediately.
ALTER TABLE users ADD COLUMN role TEXT CHECK (role IN ('member', 'viewer'));
ALTER TABLE users ADD COLUMN viewer_scope TEXT CHECK (viewer_scope IN ('all', 'selected'));

-- Existing members keep their current rights.
UPDATE users SET role = 'member' WHERE account_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS viewer_clients (
  user_id   TEXT NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_viewer_clients_client ON viewer_clients(client_id);

-- Owner-controlled switch (stored on the owner's settings row): members and
-- viewers see client rates and money amounts only when 1.
ALTER TABLE user_settings ADD COLUMN members_see_money INTEGER NOT NULL DEFAULT 0
  CHECK (members_see_money IN (0, 1));
