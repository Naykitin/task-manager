-- Who a task is assigned to: a login of the task's account (owner or member)
-- who can see the board, or NULL. Cleared when that person is removed, becomes
-- a viewer or can no longer see the board (worker/lib/scope.ts). Additive.
ALTER TABLE tasks ADD COLUMN assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id);
