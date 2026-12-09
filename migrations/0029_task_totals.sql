-- Performance round 2: a board load summed every finished time entry of its tasks
-- (46,505 rows read for a board of 1,500 tasks and 20,000 entries, see
-- test/perf/rows.perf.ts). Each task now carries its totals, kept by triggers so every
-- way of writing time (timer, manual entry, edit, delete, CSV import, member removal,
-- the operator CLI) updates them without code having to remember:
--   tasks.tracked_seconds  finished time of everyone on the task
--   tasks.pomodoro_total   completed Pomodoro focus intervals on the task
-- A member whose owner hides colleagues' activity still gets a live sum of their own.
-- Backups (lib/backup.ts) write triggers after the rows, so a restore does not count twice.
-- Additive: old code ignores the columns; the triggers keep them right under old code too.
ALTER TABLE tasks ADD COLUMN tracked_seconds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN pomodoro_total INTEGER NOT NULL DEFAULT 0;

UPDATE tasks SET
  tracked_seconds = COALESCE((SELECT SUM(te.duration_seconds) FROM time_entries te
                               WHERE te.task_id = tasks.id AND te.ended_at IS NOT NULL), 0),
  pomodoro_total  = (SELECT COUNT(*) FROM pomodoro_done pd WHERE pd.task_id = tasks.id);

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

-- New and moved tasks look up the last position of a column (MAX(position)): 501 rows
-- read on a column of 500 tasks, 1 with this index. It also serves every lookup by
-- column_id, so the old single-column index goes.
CREATE INDEX IF NOT EXISTS idx_tasks_column_position ON tasks(column_id, position);
DROP INDEX IF EXISTS idx_tasks_column;
