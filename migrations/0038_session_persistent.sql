-- "Keep me signed in" (legal self-check: AEPD cookie guide / WP194 3.2). The session
-- cookie lasts until the browser closes unless the person ticked the box; the choice is
-- stored on the session so every cookie re-issued for it (password change, sign out
-- everywhere) keeps it. The server-side lifetime (30 days) is the same either way.
-- New rows: 0 unless the code writes 1 (auth.ts createSessionToken always writes it).
-- Existing rows got a 30-day cookie before the choice existed: they stay persistent, so
-- the deploy signs nobody out and a later password change keeps their 30-day cookie.
ALTER TABLE sessions ADD COLUMN persistent INTEGER NOT NULL DEFAULT 0;
UPDATE sessions SET persistent = 1;
