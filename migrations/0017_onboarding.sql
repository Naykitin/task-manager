-- When a login finished or skipped the welcome steps. NULL: show them.
-- Logins that existed before this migration count as onboarded.
ALTER TABLE users ADD COLUMN onboarded_at TEXT;
UPDATE users SET onboarded_at = created_at WHERE onboarded_at IS NULL;
