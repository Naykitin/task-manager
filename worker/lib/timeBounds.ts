// Sane bounds for a time entry, on every way one is written (manual entry, edit, import):
// a single entry spanning years would inflate billable hours and overflow money maths.

/** Longest single entry: a week (a forgotten timer, or one day's total of a team). */
export const MAX_ENTRY_SECONDS = 7 * 24 * 3600;
const MIN_START_MS = Date.UTC(2000, 0, 1);

/** Null when the entry is acceptable, else the reason (for a 400 or an import problem). */
export function entryProblem(startMs: number, endMs: number, now = Date.now()): string | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "invalid date";
  if (endMs <= startMs) return "ended_at must be after started_at";
  if (startMs < MIN_START_MS) return "started_at must be in 2000 or later";
  if (endMs > now + 24 * 3600 * 1000) return "ended_at cannot be more than a day in the future";
  if ((endMs - startMs) / 1000 > MAX_ENTRY_SECONDS) return "one entry can be at most 7 days long";
  return null;
}
