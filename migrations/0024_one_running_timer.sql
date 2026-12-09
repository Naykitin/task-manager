-- One running timer per login, enforced by the database (it was only enforced in code:
-- openEntry() stopped the old timer and inserted the new one in two statements, so two
-- simultaneous starts could both find nothing to stop and leave two open entries).
--
-- 1. Close duplicates that may already exist: each extra open entry ends when the
--    next one of the same login started (what a sequential start would have done);
--    the latest one stays running. The ends are computed into a helper table first so
--    the update does not read rows it has already changed.
CREATE TABLE _timer_dupes AS
  SELECT id,
         LEAD(started_at) OVER (PARTITION BY user_id ORDER BY started_at, id) AS next_start
    FROM time_entries
   WHERE ended_at IS NULL;

UPDATE time_entries
   SET ended_at = (SELECT next_start FROM _timer_dupes d WHERE d.id = time_entries.id),
       duration_seconds = MAX(0, CAST(ROUND(
         (julianday((SELECT next_start FROM _timer_dupes d WHERE d.id = time_entries.id))
          - julianday(started_at)) * 86400) AS INTEGER))
 WHERE id IN (SELECT id FROM _timer_dupes WHERE next_start IS NOT NULL);

DROP TABLE _timer_dupes;

-- 2. Replace the plain lookup index with a unique one (same columns, same use).
DROP INDEX IF EXISTS idx_time_entries_running;
CREATE UNIQUE INDEX IF NOT EXISTS idx_time_entries_one_running
  ON time_entries(user_id) WHERE ended_at IS NULL;
