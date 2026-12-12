-- Task cap without counting every task: each task insert checks the account's cap
-- (worker/plan.ts ACCOUNT_TASK_COUNT) inside the INSERT. It counted tasks JOIN columns
-- JOIN boards: 20,101 rows read per insert on an account of 20,000 tasks, up to 50,000
-- on a full Pro account (test/perf/task-quota.perf.ts). Each board now carries its task
-- count, kept by triggers, and the cap sums the account's boards (one row per board).
--
-- Per board, not per account: a board moving between accounts or being deleted takes its
-- count along, so no trigger has to know the account. Every way of writing tasks (create,
-- bulk create, CSV import, voice notes, move, delete of a task/column/board/account, the
-- operator CLI) keeps it right without code having to remember.
-- Backups (lib/backup.ts) recompute the counts after the rows and write triggers last.
-- Additive: old code ignores the column; the triggers keep it right under old code too.
ALTER TABLE boards ADD COLUMN task_count INTEGER NOT NULL DEFAULT 0;

UPDATE boards SET task_count =
  (SELECT COUNT(*) FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = boards.id);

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
