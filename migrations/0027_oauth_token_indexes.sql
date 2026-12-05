-- oauth_tokens cleanup and lookups without full table scans (security audit, 2026-12-05):
-- the expiry cleanup and the pruning of rotated (revoked) rows use these, and the
-- "does this client have a live token" check of client eviction becomes a point lookup.
-- Additive.
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expiry ON oauth_tokens(refresh_expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_revoked ON oauth_tokens(revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client_live ON oauth_tokens(client_id, revoked_at, refresh_expires_at);
