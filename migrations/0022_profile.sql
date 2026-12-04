-- A login's profile as others in the account see it: a display name and an
-- avatar (a key from shared/avatars.ts, never a raw symbol) with a tone.
-- All optional; without them the UI uses the email and its initials. Additive.
ALTER TABLE users ADD COLUMN display_name TEXT CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 40);
ALTER TABLE users ADD COLUMN avatar TEXT CHECK (avatar IS NULL OR length(avatar) <= 20);
ALTER TABLE users ADD COLUMN avatar_tone TEXT CHECK (avatar_tone IS NULL OR avatar_tone IN ('a', 'b', 'c', 'd', 'e', 'f'));
