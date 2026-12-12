-- Email package 2: getting-started emails (worker/lib/onboarding.ts; EMAIL_FLOWS and
-- ONBOARDING_EMAILS, lib/flags.ts). Register item 29 (private/legal-review-register.md).
--
-- users.welcome_email_at: when the welcome email was claimed for this login (sent once,
--   after the address is confirmed). users.getting_started_email_at: the same for the one
--   follow-up with tips. Both NULL for every login that exists today: the follow-up needs
--   a welcome first, so nobody already registered gets it. Deleted with the login (a users
--   column) and in the login's own export.
-- email_prefs.onboarding_tips: the switch for both (default on; one-click opt-out in each,
--   Settings > Notifications). Old code ignores it; a row it writes keeps the default.
-- email_send_counts: rebuilt to allow the new kind 'onboarding' in its CHECK (SQLite
--   cannot alter a CHECK), as in 0032 and 0033. Same columns and rows: old code keeps
--   working (it never writes 'onboarding').
-- Additive otherwise.

ALTER TABLE users ADD COLUMN welcome_email_at TEXT;
ALTER TABLE users ADD COLUMN getting_started_email_at TEXT;

ALTER TABLE email_prefs ADD COLUMN onboarding_tips INTEGER NOT NULL DEFAULT 1 CHECK (onboarding_tips IN (0, 1));

CREATE TABLE email_send_counts_new (
  day          TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('reset', 'verify', 'service', 'security', 'notify', 'contact', 'onboarding')),
  count        INTEGER NOT NULL,
  cap_reported INTEGER NOT NULL DEFAULT 0 CHECK (cap_reported IN (0, 1)),
  PRIMARY KEY (day, kind)
);
INSERT INTO email_send_counts_new (day, kind, count, cap_reported)
  SELECT day, kind, count, cap_reported FROM email_send_counts;
DROP TABLE email_send_counts;
ALTER TABLE email_send_counts_new RENAME TO email_send_counts;
