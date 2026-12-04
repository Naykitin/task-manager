-- Plans: a grant gives an account Pro (or Team) for a while or for good. Written
-- only by the operator CLI (scripts/admin grant/revoke); a payment provider
-- will write its own subscriptions table later. An account with no active
-- grant is on Free. Additive: nothing existing changes.
CREATE TABLE IF NOT EXISTS plan_grants (
  id         TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan       TEXT NOT NULL CHECK (plan IN ('pro', 'team')),
  reason     TEXT NOT NULL CHECK (reason IN ('owner', 'tester', 'promo', 'referral', 'early_user', 'support')),
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_plan_grants_account ON plan_grants(account_id);
