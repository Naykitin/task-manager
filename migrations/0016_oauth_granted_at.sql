-- When the person signed in to grant this client access. Copied unchanged to
-- the new row on every refresh-token rotation, so "connected" and "last
-- sign-in" in Settings → Integrations are not reset by refreshes.
-- NULL on rows from before this migration: read as created_at.
ALTER TABLE oauth_tokens ADD COLUMN granted_at TEXT;
