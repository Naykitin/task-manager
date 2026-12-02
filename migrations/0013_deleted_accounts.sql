-- Ids of deleted logins (owners with their whole account, members who left or
-- were removed). Only the random id and the time: no email, no content.
-- After restoring a backup or using D1 Time Travel, these users and their data
-- must be deleted again (see README, "Restoring a backup").
CREATE TABLE IF NOT EXISTS deleted_accounts (
  id         TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
