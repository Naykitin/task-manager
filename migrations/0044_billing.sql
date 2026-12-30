-- Paid Pro through Paddle (worker/lib/billing.ts, worker/routes/billing.ts).
-- plan_grants stays as it is: gifts from the operator. A paid subscription lives here,
-- so its end never touches a gift.

-- One row per "Get Pro" click, written before Paddle is asked. Its id travels in the
-- transaction's custom_data and is the only thing that ties a subscription to an account.
CREATE TABLE IF NOT EXISTS billing_checkouts (
  id             TEXT PRIMARY KEY,
  account_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The Paddle customer made for the owner's confirmed email.
  customer_id    TEXT NOT NULL,
  price_id       TEXT NOT NULL,
  transaction_id TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_checkouts_account ON billing_checkouts(account_id, created_at);

-- Paddle's subscriptions, mirrored from its webhooks.
CREATE TABLE IF NOT EXISTS billing_subscriptions (
  id             TEXT PRIMARY KEY,
  account_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Null when the buyer is not the customer made for the owner: no portal link then.
  customer_id    TEXT,
  status         TEXT NOT NULL,
  price_id       TEXT NOT NULL,
  interval       TEXT NOT NULL,
  period_ends_at TEXT,
  -- When a scheduled cancellation takes effect.
  cancel_at      TEXT,
  -- Paddle's time of the state above (nanosecond text): an older event never overwrites it.
  state_at       TEXT NOT NULL,
  checked_at     TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_account ON billing_subscriptions(account_id, status);

-- Calls to Paddle that must happen even if the first try fails: cancelling (and refunding)
-- a payment that has no account any more or a second subscription, cancelling after a
-- refund. Paddle ids only, no login ids.
CREATE TABLE IF NOT EXISTS billing_jobs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('cancel_refund', 'refunded')),
  -- 'refunded': the transaction that was paid back.
  transaction_id  TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_at         TEXT NOT NULL,
  done_at         TEXT,
  UNIQUE (subscription_id, kind, transaction_id)
);
CREATE INDEX IF NOT EXISTS idx_billing_jobs_due ON billing_jobs(done_at, next_at);
