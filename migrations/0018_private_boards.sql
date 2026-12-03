-- Private boards: 1 = only the account owner sees the board, its tasks and its
-- time. Members and viewers never do, whatever their client list says.
-- Additive: existing boards stay shared (0).
ALTER TABLE boards ADD COLUMN private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1));
