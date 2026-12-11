-- Email package 1: service emails (EMAIL_FLOWS, worker/lib/notifications.ts).
--
-- email_prefs: per LOGIN (actor), the switchable emails. No row = the defaults
--   (security_alerts on, timer_running on at 3 hours). Deleted with the login; in
--   the login's own export (and the owner's in the account export).
-- login_devices: the devices a login has signed in from, as a SHA-256 of a
--   normalised "browser family + OS" (no IP, no raw User-Agent). A sign-in from a
--   device not in the list sends a "new sign-in" alert (the first sign-in of a login
--   never does). Deleted with the login; in its own export.
-- email_login_counts: per login, topic and UTC day, how many emails of that topic
--   went out (a per-recipient cap, so an owner toggling a role or someone creating
--   API keys in a loop cannot mailbomb one address). Holds login ids: deleted with the
--   login; not exported (a rate-limit counter, like email_send_counts). Pruned as it goes.
-- time_entries.long_run_notified_at: when the "timer still running" email went out
--   for this entry (once per entry).
-- email_send_counts: rebuilt to allow the new kinds 'security' and 'notify' in its
--   CHECK (SQLite cannot alter a CHECK). Same columns and rows: old code keeps working.
-- Additive otherwise: old code ignores the new tables and the column.

CREATE TABLE IF NOT EXISTS email_prefs (
  user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  security_alerts INTEGER NOT NULL DEFAULT 1 CHECK (security_alerts IN (0, 1)),
  timer_running   INTEGER NOT NULL DEFAULT 1 CHECK (timer_running IN (0, 1)),
  timer_hours     INTEGER NOT NULL DEFAULT 3 CHECK (timer_hours BETWEEN 1 AND 12),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS login_devices (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_hash   TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, device_hash)
);

CREATE TABLE IF NOT EXISTS email_login_counts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic   TEXT NOT NULL,
  day     TEXT NOT NULL,                        -- UTC 'YYYY-MM-DD'
  count   INTEGER NOT NULL,
  PRIMARY KEY (user_id, topic, day)
);
CREATE INDEX IF NOT EXISTS idx_email_login_counts_day ON email_login_counts(day);

ALTER TABLE time_entries ADD COLUMN long_run_notified_at TEXT;

CREATE TABLE email_send_counts_new (
  day          TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('reset', 'verify', 'security', 'notify')),
  count        INTEGER NOT NULL,
  cap_reported INTEGER NOT NULL DEFAULT 0 CHECK (cap_reported IN (0, 1)),
  PRIMARY KEY (day, kind)
);
INSERT INTO email_send_counts_new (day, kind, count, cap_reported)
  SELECT day, kind, count, cap_reported FROM email_send_counts;
DROP TABLE email_send_counts;
ALTER TABLE email_send_counts_new RENAME TO email_send_counts;
