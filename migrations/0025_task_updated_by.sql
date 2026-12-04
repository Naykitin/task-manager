-- Who last changed a task's title, description or assignee (a login of the account),
-- so an edit conflict can say "X changed this task while you were editing it".
-- Not a foreign key: removeMemberLogin() clears it, and D1 does not reliably cascade.
-- Additive: old code ignores the column.
ALTER TABLE tasks ADD COLUMN updated_by TEXT;
