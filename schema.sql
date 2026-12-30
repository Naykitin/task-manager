-- Task Manager schema (Cloudflare D1 / SQLite)
-- Applied with:  wrangler d1 execute task-manager-db --local  --file=./schema.sql
--            or  wrangler d1 execute task-manager-db --remote --file=./schema.sql
--
-- This file is idempotent (CREATE TABLE IF NOT EXISTS) so it doubles as the
-- combined migrations/0001_init.sql + migrations/0002_voice_and_links.sql for
-- a fresh database. If you're upgrading an existing database instead, use
-- `wrangler d1 migrations apply` with the migrations/ folder — this file
-- defines the `tasks` columns inline rather than via ALTER TABLE, so it is
-- NOT safe to re-run against a database that already has the 0002 migration
-- applied.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Sessions issued before this instant are rejected (migrations/0008_settings.sql).
  sessions_valid_after TEXT,
  -- NULL = account owner; otherwise the owner's id (migrations/0011_account_members.sql).
  account_id    TEXT REFERENCES users(id),
  -- Role inside the account; NULL for an owner (migrations/0012_member_roles.sql).
  role          TEXT CHECK (role IN ('member', 'viewer')),
  -- Which clients this login may see: 'all' boards or 'selected' clients (see viewer_clients).
  -- Viewers and members; NULL = 'selected' for a viewer, 'all' for a member (no migration needed).
  viewer_scope  TEXT CHECK (viewer_scope IN ('all', 'selected')),
  -- Welcome steps finished or skipped; NULL = show them (migrations/0017_onboarding.sql).
  onboarded_at  TEXT,
  -- Profile others in the account see (migrations/0022_profile.sql); all optional.
  display_name  TEXT CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 40),
  avatar        TEXT CHECK (avatar IS NULL OR length(avatar) <= 20),  -- key from shared/avatars.ts
  avatar_tone   TEXT CHECK (avatar_tone IS NULL OR avatar_tone IN ('a', 'b', 'c', 'd', 'e', 'f')),
  -- When the login proved it reads its mailbox; NULL = not yet (migrations/0030_email_tokens.sql).
  email_verified_at TEXT,
  -- Getting-started emails, each sent once (migrations/0036_onboarding_emails.sql).
  welcome_email_at         TEXT,
  getting_started_email_at TEXT,
  -- When the hourly cron last finished checking this owner's budgets, and where an
  -- unfinished pass continues (migrations/0039_budget_alerts.sql).
  budget_alerts_checked_at TEXT,
  budget_alerts_offset     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_users_account ON users(account_id) WHERE account_id IS NOT NULL;

-- Clients group boards for per-customer time and money (migrations/0009_clients.sql).
CREATE TABLE IF NOT EXISTS clients (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  color       TEXT,
  is_personal INTEGER NOT NULL DEFAULT 0 CHECK (is_personal IN (0, 1)),
  rate_minor  INTEGER CHECK (rate_minor IS NULL OR rate_minor >= 0),
  currency    TEXT NOT NULL DEFAULT 'USD',
  archived_at TEXT,
  -- Budget (migrations/0019_budgets.sql): hours (seconds) or money (minor units of the
  -- client's currency), for all time or per month. All NULL = none.
  budget_kind   TEXT CHECK (budget_kind IN ('hours', 'money')),
  budget_amount INTEGER CHECK (budget_amount IS NULL OR budget_amount > 0),
  budget_period TEXT CHECK (budget_period IN ('total', 'month')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Budget alert emails claimed at 80% and 100% (migrations/0039_budget_alerts.sql,
  -- worker/lib/budgetAlerts.ts): "<kind>:<amount>:<period>:<currency>|<YYYY-MM or total>".
  budget_alert_80  TEXT,
  budget_alert_100 TEXT
);
CREATE INDEX IF NOT EXISTS idx_clients_user ON clients(user_id);

-- Clients a 'selected' viewer or member may see (migrations/0012_member_roles.sql).
-- The name is historical: members use it too.
CREATE TABLE IF NOT EXISTS viewer_clients (
  user_id   TEXT NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_viewer_clients_client ON viewer_clients(client_id);

CREATE TABLE IF NOT EXISTS boards (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  client_id  TEXT REFERENCES clients(id) ON DELETE SET NULL,
  pomodoro_enabled INTEGER NOT NULL DEFAULT 0 CHECK (pomodoro_enabled IN (0, 1)),
  -- 1 = visible to the account owner only (migrations/0018_private_boards.sql).
  private    INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1)),
  -- Budget (migrations/0019_budgets.sql): hours (seconds) or money (minor units of the
  -- client's currency), for all time or per month. All NULL = none.
  budget_kind   TEXT CHECK (budget_kind IN ('hours', 'money')),
  budget_amount INTEGER CHECK (budget_amount IS NULL OR budget_amount > 0),
  budget_period TEXT CHECK (budget_period IN ('total', 'month')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Tasks on the board, kept by triggers (migrations/0034_board_task_counts.sql; triggers
  -- at the end of this file). The task cap sums it per account.
  task_count INTEGER NOT NULL DEFAULT 0,
  -- Budget alert emails claimed at 80% and 100% (migrations/0039_budget_alerts.sql).
  budget_alert_80  TEXT,
  budget_alert_100 TEXT
);
CREATE INDEX IF NOT EXISTS idx_boards_user ON boards(user_id);
CREATE INDEX IF NOT EXISTS idx_boards_client ON boards(client_id) WHERE client_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS columns (
  id       TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  name     TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_columns_board ON columns(board_id);

-- Raw voice/text notes submitted for AI structuring, referenced by tasks.
-- Defined before `tasks` since tasks.origin_voice_note_id references it.
CREATE TABLE IF NOT EXISTS voice_notes (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  audio_url    TEXT,
  transcript   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed', 'discarded')),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  reviewed_at  TEXT,
  -- Who wrote it (a login of the account); NULL = before migration 0018, the owner's.
  -- The owner sees every note, anyone else only their own. No foreign key on purpose.
  author_id    TEXT
);
CREATE INDEX IF NOT EXISTS idx_voice_notes_user_status ON voice_notes(user_id, status);

CREATE TABLE IF NOT EXISTS tasks (
  id                   TEXT PRIMARY KEY,
  column_id            TEXT NOT NULL REFERENCES columns(id) ON DELETE CASCADE,
  title                TEXT NOT NULL,
  description          TEXT,
  position             INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  source               TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai_voice')),
  origin_voice_note_id TEXT REFERENCES voice_notes(id) ON DELETE SET NULL,
  -- Owner or member of the account who can see the board (migrations/0021_task_assignee.sql)
  assignee_id          TEXT REFERENCES users(id) ON DELETE SET NULL,
  -- Login that last changed title/description/assignee (0025); no FK, cleared on member removal
  updated_by           TEXT,
  -- Totals kept by triggers (migrations/0029_task_totals.sql; triggers at the end of this file)
  tracked_seconds      INTEGER NOT NULL DEFAULT 0,
  pomodoro_total       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tasks_column_position ON tasks(column_id, position);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id);

-- Relations between tasks (blocks / related / duplicate), surfaced on task
-- cards. Populated manually or via the voice-note apply step.
CREATE TABLE IF NOT EXISTS task_links (
  id            TEXT PRIMARY KEY,
  from_task_id  TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  to_task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL CHECK (relation_type IN ('blocks', 'related', 'duplicate')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (from_task_id, to_task_id, relation_type)
);
CREATE INDEX IF NOT EXISTS idx_task_links_from ON task_links(from_task_id);
CREATE INDEX IF NOT EXISTS idx_task_links_to ON task_links(to_task_id);

CREATE TABLE IF NOT EXISTS time_entries (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at       TEXT NOT NULL,
  ended_at         TEXT,
  duration_seconds INTEGER,
  rate_minor       INTEGER, -- rate snapshot when started (0009)
  currency         TEXT,
  -- When the "timer still running" email went out for this entry (0032).
  long_run_notified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_time_entries_task ON time_entries(task_id);
CREATE INDEX IF NOT EXISTS idx_time_entries_user ON time_entries(user_id);
-- At most one running timer per login + task (ended_at IS NULL), enforced here (0040);
-- single-timer mode is enforced in application code unless user_settings.parallel_timers = 1.
CREATE UNIQUE INDEX IF NOT EXISTS idx_time_entries_one_running_per_task
  ON time_entries(user_id, task_id) WHERE ended_at IS NULL;
-- Fast lookup of all running timers for a login, ordered by start time.
CREATE INDEX IF NOT EXISTS idx_time_entries_user_running
  ON time_entries(user_id, started_at) WHERE ended_at IS NULL;
-- Timesheet queries scan completed entries by user + start time.
CREATE INDEX IF NOT EXISTS idx_time_entries_user_started
  ON time_entries(user_id, started_at) WHERE ended_at IS NOT NULL;


-- API keys for the MCP endpoint (see migrations/0003_api_keys.sql).
CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  key_prefix   TEXT NOT NULL,
  scopes       TEXT NOT NULL DEFAULT 'read,write',
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_used_at TEXT,
  revoked_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);


-- OAuth 2.1 for remote MCP connectors (see migrations/0004_oauth.sql).
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL, -- JSON array
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- 1: our own native app, the only kind that may get scope 'app' (migrations/0041).
  first_party   INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris, first_party)
VALUES ('naykit-windows', 'Naykit for Windows', '["http://127.0.0.1/callback"]', 1),
       ('naykit-android', 'Naykit for Android', '["com.naykit.app:/oauth/callback"]', 1),
       ('naykit-ios', 'Naykit for iOS', '["com.naykit.app:/oauth/callback"]', 1),
       ('naykit-macos', 'Naykit for Mac', '["com.naykit.app:/oauth/callback"]', 1);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes         TEXT NOT NULL,
  expires_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  id                 TEXT PRIMARY KEY,
  access_hash        TEXT NOT NULL UNIQUE,
  refresh_hash       TEXT NOT NULL UNIQUE,
  client_id          TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scopes             TEXT NOT NULL,
  access_expires_at  TEXT NOT NULL,
  refresh_expires_at TEXT NOT NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_used_at       TEXT,
  revoked_at         TEXT,
  -- Sign-in time of the grant, kept across refreshes (migrations/0016).
  granted_at         TEXT,
  -- Native apps: one id per signed-in device, kept across refreshes (migrations/0041).
  grant_id           TEXT,
  device_name        TEXT
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user ON oauth_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens(grant_id) WHERE grant_id IS NOT NULL;



-- Audit log of MCP tool calls (see migrations/0005_mcp_audit.sql).
-- Browser sessions (migrations/0026_sessions.sql): the JWT carries the row id as `sid`.
CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT,
  user_agent   TEXT,
  revoked_at   TEXT,
  -- When the person signed in on it (password or Google); NULL after "sign out
  -- everywhere" (migrations/0035_user_identities.sql, auth.ts sessionIsRecent).
  signed_in_at TEXT,
  -- 1: "Keep me signed in" was ticked, the cookie lasts 30 days; 0: a browser-session
  -- cookie, gone when the browser closes (migrations/0038_session_persistent.sql,
  -- auth.ts sessionCookie). The server-side lifetime is 30 days either way.
  persistent   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- External sign-in ("Continue with Google", migrations/0035_user_identities.sql):
-- provider + subject open one login; one identity per provider per login.
CREATE TABLE IF NOT EXISTS user_identities (
  provider   TEXT NOT NULL CHECK (provider IN ('google')),
  subject    TEXT NOT NULL,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (provider, subject)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id, provider);

CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source     TEXT NOT NULL CHECK (source IN ('api_key', 'oauth')),
  credential TEXT NOT NULL, -- API key name or OAuth client name
  tool       TEXT NOT NULL,
  ok         INTEGER NOT NULL DEFAULT 1,
  error      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_user_time ON mcp_audit_log(user_id, created_at DESC);



-- Performance & Security indexes (see migrations/0006_perf_and_security.sql).

-- 1. Index for oauth_tokens cleanup and grant listing
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_cleanup
  ON oauth_tokens(refresh_expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user_client
  ON oauth_tokens(user_id, client_id, created_at DESC);

-- Cleanup and eviction without full scans (migrations/0027_oauth_token_indexes.sql).
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expiry ON oauth_tokens(refresh_expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_revoked ON oauth_tokens(revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client_live ON oauth_tokens(client_id, revoked_at, refresh_expires_at);

-- 2. Index for oauth_codes cleanup and foreign keys
CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires
  ON oauth_codes(expires_at);

CREATE INDEX IF NOT EXISTS idx_oauth_codes_client
  ON oauth_codes(client_id);

CREATE INDEX IF NOT EXISTS idx_oauth_codes_user
  ON oauth_codes(user_id);

-- 3. Index for global mcp_audit_log cleanup
CREATE INDEX IF NOT EXISTS idx_mcp_audit_created
  ON mcp_audit_log(created_at);

-- 4. Composite index for api_keys list query (user_id + created_at)
CREATE INDEX IF NOT EXISTS idx_api_keys_user_created
  ON api_keys(user_id, created_at DESC);

-- 5. Foreign key index on tasks.origin_voice_note_id
CREATE INDEX IF NOT EXISTS idx_tasks_origin_voice_note
  ON tasks(origin_voice_note_id)
  WHERE origin_voice_note_id IS NOT NULL;

-- 6. Index on tasks.updated_at for search ordering
CREATE INDEX IF NOT EXISTS idx_tasks_updated_at
  ON tasks(updated_at DESC);

-- Checklist steps per task (see migrations/0007_task_checklist.sql).
CREATE TABLE IF NOT EXISTS task_checklist_items (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  done       INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_checklist_task ON task_checklist_items(task_id, position);

-- Per-user settings (see migrations/0008_settings.sql).
CREATE TABLE IF NOT EXISTS user_settings (
  user_id             TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  voice_enabled       INTEGER NOT NULL DEFAULT 0 CHECK (voice_enabled IN (0, 1)),
  auto_stop_hours     INTEGER NOT NULL DEFAULT 0 CHECK (auto_stop_hours BETWEEN 0 AND 72),
  anthropic_key_enc   TEXT,
  anthropic_key_last4 TEXT,
  pomo_focus_min      INTEGER NOT NULL DEFAULT 25 CHECK (pomo_focus_min  BETWEEN 1 AND 180),
  pomo_short_min      INTEGER NOT NULL DEFAULT 5  CHECK (pomo_short_min  BETWEEN 1 AND 60),
  pomo_long_min       INTEGER NOT NULL DEFAULT 15 CHECK (pomo_long_min   BETWEEN 1 AND 120),
  pomo_long_every     INTEGER NOT NULL DEFAULT 4  CHECK (pomo_long_every BETWEEN 2 AND 12),
  pomo_auto_start     INTEGER NOT NULL DEFAULT 0  CHECK (pomo_auto_start IN (0, 1)),
  -- Owner's row: members/viewers may see rates and amounts (migrations/0012_member_roles.sql).
  members_see_money   INTEGER NOT NULL DEFAULT 0  CHECK (members_see_money IN (0, 1)),
  -- Owner's row: members see colleagues' current work and hours (migrations/0023_members_see_activity.sql).
  members_see_activity INTEGER NOT NULL DEFAULT 1 CHECK (members_see_activity IN (0, 1)),
  -- Personal: allow running timers on multiple tasks at once (migrations/0040_parallel_timers.sql).
  parallel_timers     INTEGER NOT NULL DEFAULT 0  CHECK (parallel_timers IN (0, 1)),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Pomodoro (see migrations/0010_pomodoro.sql).
CREATE TABLE IF NOT EXISTS pomodoro_sessions (
  user_id          TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  phase            TEXT NOT NULL CHECK (phase IN ('focus', 'short_break', 'long_break')),
  status           TEXT NOT NULL CHECK (status IN ('running', 'paused', 'waiting')),
  phase_started_at TEXT,
  phase_ends_at    TEXT,
  remaining_ms     INTEGER,
  cycle            INTEGER NOT NULL DEFAULT 0,
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_pomodoro_sessions_task ON pomodoro_sessions(task_id);

CREATE TABLE IF NOT EXISTS pomodoro_done (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id      TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  completed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pomodoro_done_task ON pomodoro_done(task_id);
CREATE INDEX IF NOT EXISTS idx_pomodoro_done_user ON pomodoro_done(user_id, completed_at);

-- Ids of deleted logins, so a restored backup can be cleaned again
-- (migrations/0013_deleted_accounts.sql). No email, no content.
CREATE TABLE IF NOT EXISTS deleted_accounts (
  id         TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Accepted versions of the Terms and Privacy Policy, per login
-- (migrations/0014_terms_acceptances.sql).
CREATE TABLE IF NOT EXISTS terms_acceptances (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version     TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (user_id, version)
);

-- Operator actions from scripts/admin (migrations/0015_admin_audit.sql). Ids only.
CREATE TABLE IF NOT EXISTS admin_audit (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  action    TEXT NOT NULL,
  target_id TEXT,
  detail    TEXT
);

-- Plan grants: Pro or Team for an account, from the operator CLI
-- (migrations/0020_plan_grants.sql). No grant = Free.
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

-- Read-only client links (migrations/0028_client_links.sql): one per client. Only a
-- SHA-256 of the link is looked up; token_enc lets the owner copy it again.
CREATE TABLE IF NOT EXISTS client_links (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id         TEXT NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
  token_hash        TEXT NOT NULL UNIQUE,
  token_enc         TEXT,
  show_money        INTEGER NOT NULL DEFAULT 0 CHECK (show_money IN (0, 1)),
  show_people       INTEGER NOT NULL DEFAULT 0 CHECK (show_people IN (0, 1)),
  show_descriptions INTEGER NOT NULL DEFAULT 0 CHECK (show_descriptions IN (0, 1)),
  expires_at        TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_client_links_account ON client_links(account_id);

-- Password reset and email verification links (migrations/0030_email_tokens.sql).
-- Only a SHA-256 of the link is stored; single-use, short-lived.
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('reset', 'verify')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(user_id, purpose);

-- Global daily cap on outgoing email (migrations/0031_email_send_counts.sql, kinds
-- extended in 0032, 'contact' in 0033, 'onboarding' in 0036, 'budget' in 0039). One row per UTC day and kind of email, no personal data: not
-- account data (not deleted or exported with one).
CREATE TABLE IF NOT EXISTS email_send_counts (
  day          TEXT NOT NULL,                   -- UTC 'YYYY-MM-DD'
  kind         TEXT NOT NULL CHECK (kind IN ('reset', 'verify', 'service', 'security', 'notify', 'contact', 'onboarding', 'budget')),
  count        INTEGER NOT NULL,
  cap_reported INTEGER NOT NULL DEFAULT 0 CHECK (cap_reported IN (0, 1)),
  PRIMARY KEY (day, kind)
);

-- Service emails (migrations/0032_email_notifications.sql, worker/lib/notifications.ts).
-- Per-login switches for the switchable emails; no row = the defaults. unsub_version
-- is in the HMAC of the unsubscribe links: bumping it ends the links already sent.
CREATE TABLE IF NOT EXISTS email_prefs (
  user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  security_alerts INTEGER NOT NULL DEFAULT 1 CHECK (security_alerts IN (0, 1)),
  timer_running   INTEGER NOT NULL DEFAULT 1 CHECK (timer_running IN (0, 1)),
  timer_hours     INTEGER NOT NULL DEFAULT 4 CHECK (timer_hours BETWEEN 1 AND 12),
  unsub_version   INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Getting-started emails (migrations/0036_onboarding_emails.sql). Opt-in: every insert
  -- writes it (sign-up stores the tick, Google sign-up and one-click unsubscribe write 0)
  -- and a missing row means off; the column default of 1 is never relied on. Migration
  -- 0037 reset rows made while it was opt-out.
  onboarding_tips INTEGER NOT NULL DEFAULT 1 CHECK (onboarding_tips IN (0, 1)),
  -- Budget alert emails to the owner (migrations/0039_budget_alerts.sql); default on, and
  -- every insert writes it explicitly.
  budget_alerts   INTEGER NOT NULL DEFAULT 1 CHECK (budget_alerts IN (0, 1))
);
-- Devices a login signed in from: SHA-256 of "browser family + OS" (no IP, no raw UA).
CREATE TABLE IF NOT EXISTS login_devices (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_hash   TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, device_hash)
);
-- Per-recipient-address daily cap per topic of email (SHA-256 of the address; a
-- pseudonymous rate-limit counter (HMAC of the address) pruned after two days: not account data, survives a deletion).
CREATE TABLE IF NOT EXISTS email_recipient_counts (
  address_hash TEXT NOT NULL,                   -- SHA-256 hex of lower(trim(address))
  topic        TEXT NOT NULL,
  day          TEXT NOT NULL,                   -- UTC 'YYYY-MM-DD'
  count        INTEGER NOT NULL,
  PRIMARY KEY (address_hash, topic, day)
);
CREATE INDEX IF NOT EXISTS idx_email_recipient_counts_day ON email_recipient_counts(day);

-- Task totals (migrations/0029_task_totals.sql): every write of time or Pomodoros keeps
-- tasks.tracked_seconds and tasks.pomodoro_total right, whatever code path made it.
CREATE TRIGGER IF NOT EXISTS trg_time_entries_total_ins AFTER INSERT ON time_entries
WHEN NEW.ended_at IS NOT NULL
BEGIN
  UPDATE tasks SET tracked_seconds = tracked_seconds + COALESCE(NEW.duration_seconds, 0) WHERE id = NEW.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_time_entries_total_del AFTER DELETE ON time_entries
WHEN OLD.ended_at IS NOT NULL
BEGIN
  UPDATE tasks SET tracked_seconds = tracked_seconds - COALESCE(OLD.duration_seconds, 0) WHERE id = OLD.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_time_entries_total_upd AFTER UPDATE OF task_id, ended_at, duration_seconds ON time_entries
BEGIN
  UPDATE tasks SET tracked_seconds = tracked_seconds - COALESCE(OLD.duration_seconds, 0)
   WHERE id = OLD.task_id AND OLD.ended_at IS NOT NULL;
  UPDATE tasks SET tracked_seconds = tracked_seconds + COALESCE(NEW.duration_seconds, 0)
   WHERE id = NEW.task_id AND NEW.ended_at IS NOT NULL;
END;

CREATE TRIGGER IF NOT EXISTS trg_pomodoro_done_total_ins AFTER INSERT ON pomodoro_done
BEGIN
  UPDATE tasks SET pomodoro_total = pomodoro_total + 1 WHERE id = NEW.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_pomodoro_done_total_del AFTER DELETE ON pomodoro_done
BEGIN
  UPDATE tasks SET pomodoro_total = pomodoro_total - 1 WHERE id = OLD.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_pomodoro_done_total_upd AFTER UPDATE OF task_id ON pomodoro_done
BEGIN
  UPDATE tasks SET pomodoro_total = pomodoro_total - 1 WHERE id = OLD.task_id;
  UPDATE tasks SET pomodoro_total = pomodoro_total + 1 WHERE id = NEW.task_id;
END;

-- Board task counts (migrations/0034_board_task_counts.sql): every task insert, move and
-- delete keeps boards.task_count; the task cap (worker/plan.ts) sums it per account.
CREATE TRIGGER IF NOT EXISTS trg_tasks_board_count_ins AFTER INSERT ON tasks
BEGIN
  UPDATE boards SET task_count = task_count + 1
   WHERE id = (SELECT board_id FROM columns WHERE id = NEW.column_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_tasks_board_count_del AFTER DELETE ON tasks
BEGIN
  UPDATE boards SET task_count = task_count - 1
   WHERE id = (SELECT board_id FROM columns WHERE id = OLD.column_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_tasks_board_count_upd AFTER UPDATE OF column_id ON tasks
WHEN OLD.column_id IS NOT NEW.column_id
BEGIN
  UPDATE boards SET task_count = task_count - 1
   WHERE id = (SELECT board_id FROM columns WHERE id = OLD.column_id);
  UPDATE boards SET task_count = task_count + 1
   WHERE id = (SELECT board_id FROM columns WHERE id = NEW.column_id);
END;

-- A column moved to another board takes its tasks along.
CREATE TRIGGER IF NOT EXISTS trg_columns_board_count_upd AFTER UPDATE OF board_id ON columns
WHEN OLD.board_id IS NOT NEW.board_id
BEGIN
  UPDATE boards SET task_count = task_count - (SELECT COUNT(*) FROM tasks WHERE column_id = NEW.id)
   WHERE id = OLD.board_id;
  UPDATE boards SET task_count = task_count + (SELECT COUNT(*) FROM tasks WHERE column_id = NEW.id)
   WHERE id = NEW.board_id;
END;

-- The app deletes a column's tasks first (counted above), so this subtracts nothing.
-- Should tasks ever go by a foreign-key cascade instead, their column is already gone
-- when their delete trigger runs (it then changes nothing): they are subtracted here,
-- while the column still exists. Reads only the column's own tasks.
CREATE TRIGGER IF NOT EXISTS trg_columns_board_count_del BEFORE DELETE ON columns
BEGIN
  UPDATE boards SET task_count = task_count - (SELECT COUNT(*) FROM tasks WHERE column_id = OLD.id)
   WHERE id = OLD.board_id;
END;

-- Paid Pro through Paddle (migrations/0044_billing.sql).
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
  created_at     TEXT NOT NULL,
  -- migrations/0045_team_plan.sql
  plan           TEXT NOT NULL DEFAULT 'pro' CHECK (plan IN ('pro', 'team')),
  -- While a plan change is being paid: no second one until then.
  change_until   TEXT,
  -- The renewal already announced by email (migrations/0046_renewal_notice.sql).
  renewal_notice_for TEXT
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
