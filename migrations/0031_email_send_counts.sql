-- Global daily cap on outgoing email (worker/lib/email.ts claimSendSlot): a safety net
-- against abuse and cost. One row per UTC day and kind of email ('reset', 'verify'):
-- each kind has its own budget of EMAIL_DAILY_LIMIT, so a flood of sign-ups cannot use
-- up the password resets. count = emails handed to a real provider (or the tests'
-- capture); cap_reported = reaching the limit was already reported to Sentry that day.
-- No personal data: not account data, so it is neither deleted with an account nor
-- exported. Rows older than 40 days are pruned as sends go.
-- Additive: old code ignores the table.
CREATE TABLE IF NOT EXISTS email_send_counts (
  day          TEXT NOT NULL,                   -- UTC 'YYYY-MM-DD'
  kind         TEXT NOT NULL CHECK (kind IN ('reset', 'verify')),
  count        INTEGER NOT NULL,
  cap_reported INTEGER NOT NULL DEFAULT 0 CHECK (cap_reported IN (0, 1)),
  PRIMARY KEY (day, kind)
);
