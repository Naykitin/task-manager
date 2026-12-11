-- Global daily cap on outgoing email (worker/lib/email.ts claimSendSlot): a safety net
-- against abuse and cost. One row per UTC day: how many emails were handed to a real
-- provider (or the tests' capture), and whether reaching EMAIL_DAILY_LIMIT was already
-- reported to Sentry that day. No personal data: not account data, so it is neither
-- deleted with an account nor exported. Rows older than 40 days are pruned as sends go.
-- Additive: old code ignores the table.
CREATE TABLE IF NOT EXISTS email_send_counts (
  day          TEXT PRIMARY KEY,                -- UTC 'YYYY-MM-DD'
  count        INTEGER NOT NULL,
  cap_reported INTEGER NOT NULL DEFAULT 0 CHECK (cap_reported IN (0, 1))
);
