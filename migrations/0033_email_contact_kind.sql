-- The landing's contact form (worker/routes/contact.ts) sends one email per message to
-- our own inbox, counted under its own kind 'contact' in the global daily cap.
-- email_send_counts is rebuilt to allow it in its CHECK (SQLite cannot alter a CHECK),
-- as in 0032. Same columns and rows: old code keeps working (it never writes 'contact').
-- The per-visitor-address cap reuses email_recipient_counts (topic 'contact'): no change.
CREATE TABLE email_send_counts_new (
  day          TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('reset', 'verify', 'service', 'security', 'notify', 'contact')),
  count        INTEGER NOT NULL,
  cap_reported INTEGER NOT NULL DEFAULT 0 CHECK (cap_reported IN (0, 1)),
  PRIMARY KEY (day, kind)
);
INSERT INTO email_send_counts_new (day, kind, count, cap_reported)
  SELECT day, kind, count, cap_reported FROM email_send_counts;
DROP TABLE email_send_counts;
ALTER TABLE email_send_counts_new RENAME TO email_send_counts;
