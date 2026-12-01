-- Account members: extra logins that work inside the owner's account.
-- account_id IS NULL  -> the user is an account owner.
-- account_id = <id>   -> the user is a member of that owner's account.
-- Data (boards, clients, voice notes) always belongs to the owner's id; a
-- member only owns their own credentials, timers and Pomodoro state.
ALTER TABLE users ADD COLUMN account_id TEXT REFERENCES users(id);

CREATE INDEX IF NOT EXISTS idx_users_account ON users(account_id) WHERE account_id IS NOT NULL;
