-- Private boards: 1 = only the account owner sees the board, its tasks and its
-- time. Members and viewers never do, whatever their client list says.
-- Additive: existing boards stay shared (0).
ALTER TABLE boards ADD COLUMN private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1));

-- Voice notes: who wrote them. The Voice Inbox is a list per account, so without an
-- author a member could read the owner's transcripts (which may be about a private
-- board). The owner sees every note; anyone else only their own. NULL (notes from before
-- this migration): the owner's, since the author was never recorded. Plain TEXT, no
-- foreign key: removing a login must not be blocked by, or delete, the notes.
ALTER TABLE voice_notes ADD COLUMN author_id TEXT;
