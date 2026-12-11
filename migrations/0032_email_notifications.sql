-- Email package 1: service emails (EMAIL_FLOWS, worker/lib/notifications.ts).
--
-- email_prefs: per LOGIN (actor), the switchable emails. No row = the defaults
--   (security_alerts on, timer_running on at 4 hours). unsub_version is part of the
--   HMAC of the unsubscribe links: bumping it (UPDATE email_prefs SET unsub_version =
--   unsub_version + 1 ...) ends every unsubscribe link already sent to that login.
--   Deleted with the login; in the login's own export (and the owner's in the account
--   export).
-- login_devices: the devices a login has signed in from, as a SHA-256 of a
--   normalised "browser family + OS" (no IP, no raw User-Agent). A sign-in from a
--   device not in the list sends a "new sign-in" alert (the first sign-in of a login
--   never does). Deleted with the login; in its own export.
-- email_recipient_counts: per recipient ADDRESS (SHA-256 of the trimmed, lower-case
--   address), topic and UTC day, how many emails of that topic went out: a cap per
--   address, so an owner creating and deleting member logins on one address, toggling
--   a role, or a script creating API keys cannot mailbomb it. Keyed by the address, not
--   the login, so deleting a login does not reset it. No login id and pruned after two
--   days: a pseudonymous rate-limit counter (HMAC of the address), like email_send_counts not account data (neither
--   deleted with an account nor exported).
-- time_entries.long_run_notified_at: when the "timer still running" email went out
--   for this entry (once per entry).
-- email_send_counts: rebuilt to allow the new kinds 'service', 'security' and 'notify'
--   in its CHECK (SQLite cannot alter a CHECK). Same columns and rows: old code keeps
--   working.
-- Additive otherwise: old code ignores the new tables and the column.

CREATE TABLE IF NOT EXISTS email_prefs (
  user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  security_alerts INTEGER NOT NULL DEFAULT 1 CHECK (security_alerts IN (0, 1)),
  timer_running   INTEGER NOT NULL DEFAULT 1 CHECK (timer_running IN (0, 1)),
  timer_hours     INTEGER NOT NULL DEFAULT 4 CHECK (timer_hours BETWEEN 1 AND 12),
  unsub_version   INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS login_devices (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_hash   TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, device_hash)
);

CREATE TABLE IF NOT EXISTS email_recipient_counts (
  address_hash TEXT NOT NULL,                   -- SHA-256 hex of lower(trim(address))
  topic        TEXT NOT NULL,
  day          TEXT NOT NULL,                   -- UTC 'YYYY-MM-DD'
  count        INTEGER NOT NULL,
  PRIMARY KEY (address_hash, topic, day)
);
CREATE INDEX IF NOT EXISTS idx_email_recipient_counts_day ON email_recipient_counts(day);

ALTER TABLE time_entries ADD COLUMN long_run_notified_at TEXT;

CREATE TABLE email_send_counts_new (
  day          TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('reset', 'verify', 'service', 'security', 'notify')),
  count        INTEGER NOT NULL,
  cap_reported INTEGER NOT NULL DEFAULT 0 CHECK (cap_reported IN (0, 1)),
  PRIMARY KEY (day, kind)
);
INSERT INTO email_send_counts_new (day, kind, count, cap_reported)
  SELECT day, kind, count, cap_reported FROM email_send_counts;
DROP TABLE email_send_counts;
ALTER TABLE email_send_counts_new RENAME TO email_send_counts;
