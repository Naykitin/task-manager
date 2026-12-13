-- Budget alert emails (worker/lib/budgetAlerts.ts; EMAIL_FLOWS, lib/flags.ts). The hourly
-- cron emails the account owner when a client's or board's budget reaches 80% and when
-- it is used up. Register item 31 (private/legal-review-register.md).
--
-- clients/boards.budget_alert_80, budget_alert_100: what was claimed for each threshold,
--   as "<kind>:<amount>:<period>:<currency>|<period key>" (period key "YYYY-MM" in UTC
--   for a monthly budget, "total" otherwise). A row whose value differs from the budget's
--   current key has not been alerted: a new month, or a changed budget, starts afresh.
--   The budget PATCH also clears both when the budget really changes. NULL for every
--   row today. Deleted with the row; in the owner's export.
-- users.budget_alerts_checked_at: when the cron last finished a pass over the account's
--   budgets, so accounts take turns when there are more than one run can check (owner
--   logins only). users.budget_alerts_offset: where the pass continues when an account has
--   more budgets than one run can count (0 = from the start).
-- email_prefs.budget_alerts: the switch (default on: a notice about limits the owner set
--   themselves; one-click opt-out in each email, Settings > Notifications). Every insert
--   writes it explicitly. Old code ignores it; a row it writes gets the default (on).
-- email_send_counts: rebuilt to allow the new kind 'budget' in its CHECK (SQLite cannot
--   alter a CHECK), as in 0032, 0033 and 0036. Same columns and rows.
-- Additive otherwise: old code keeps working.

ALTER TABLE clients ADD COLUMN budget_alert_80 TEXT;
ALTER TABLE clients ADD COLUMN budget_alert_100 TEXT;
ALTER TABLE boards ADD COLUMN budget_alert_80 TEXT;
ALTER TABLE boards ADD COLUMN budget_alert_100 TEXT;

ALTER TABLE users ADD COLUMN budget_alerts_checked_at TEXT;
ALTER TABLE users ADD COLUMN budget_alerts_offset INTEGER NOT NULL DEFAULT 0;

ALTER TABLE email_prefs ADD COLUMN budget_alerts INTEGER NOT NULL DEFAULT 1 CHECK (budget_alerts IN (0, 1));

CREATE TABLE email_send_counts_new (
  day          TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('reset', 'verify', 'service', 'security', 'notify', 'contact', 'onboarding', 'budget')),
  count        INTEGER NOT NULL,
  cap_reported INTEGER NOT NULL DEFAULT 0 CHECK (cap_reported IN (0, 1)),
  PRIMARY KEY (day, kind)
);
INSERT INTO email_send_counts_new (day, kind, count, cap_reported)
  SELECT day, kind, count, cap_reported FROM email_send_counts;
DROP TABLE email_send_counts;
ALTER TABLE email_send_counts_new RENAME TO email_send_counts;
