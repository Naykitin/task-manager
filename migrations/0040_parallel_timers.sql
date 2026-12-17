-- Parallel task timers (Settings > Time tracking): opt-in per login.
-- When enabled, a user can run timers on multiple tasks at once (at most one
-- open timer per (user_id, task_id)). Overlapping time within the same client
-- is deduplicated per user in reports, timesheets, and budgets.

ALTER TABLE user_settings
  ADD COLUMN parallel_timers INTEGER NOT NULL DEFAULT 0 CHECK (parallel_timers IN (0, 1));

DROP INDEX IF EXISTS idx_time_entries_one_running;

CREATE UNIQUE INDEX IF NOT EXISTS idx_time_entries_one_running_per_task
  ON time_entries(user_id, task_id) WHERE ended_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_time_entries_user_running
  ON time_entries(user_id, started_at) WHERE ended_at IS NULL;
