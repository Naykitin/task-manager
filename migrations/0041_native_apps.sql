-- Native apps (Windows first) sign in as built-in OAuth clients and call /api with a
-- Bearer token of scope 'app' (worker/nativeAuth.ts).
-- first_party: only these clients may get scope 'app'. Registration is open and never
-- sets it; a built-in client is never evicted to make room for another.
ALTER TABLE oauth_clients ADD COLUMN first_party INTEGER NOT NULL DEFAULT 0;
-- One grant_id per signed-in device, kept across refreshes: signing out one computer (or
-- a reused refresh token on it) leaves the person's other computers alone. NULL for MCP
-- apps, which are revoked per app.
ALTER TABLE oauth_tokens ADD COLUMN grant_id TEXT;
ALTER TABLE oauth_tokens ADD COLUMN device_name TEXT;
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens(grant_id) WHERE grant_id IS NOT NULL;

-- Loopback redirect: the app listens on any free port (RFC 8252 7.3).
INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris, first_party)
VALUES ('naykit-windows', 'Naykit for Windows', '["http://127.0.0.1/callback"]', 1);
