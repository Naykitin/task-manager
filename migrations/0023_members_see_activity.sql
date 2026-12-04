-- Owner-controlled switch (stored on the owner's settings row): members see what their
-- colleagues are working on right now and each person's hours (who is tracking now,
-- the Person breakdown of the Timesheet and Report). Default on (0 = hidden from
-- members; the owner always sees it, viewers never do).
ALTER TABLE user_settings ADD COLUMN members_see_activity INTEGER NOT NULL DEFAULT 1
  CHECK (members_see_activity IN (0, 1));
