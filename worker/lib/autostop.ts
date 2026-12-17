import type { Env } from "../env.ts";
import { MAX_ENTRY_SECONDS } from "./timeBounds.ts";

// "Stop a forgotten timer after N hours" (Settings > Time tracking).
// Enforced lazily, without a cron: whenever a timer is read, started or
// stopped, an entry that ran past the limit is ended at start + limit.

export async function getAutoStopHours(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT auto_stop_hours FROM user_settings WHERE user_id = ?")
    .bind(userId)
    .first<{ auto_stop_hours: number }>();
  return row?.auto_stop_hours ?? 0;
}

/**
 * The end time to record: `endedAt`, but never later than start + the person's auto-stop
 * limit, and never later than start + MAX_ENTRY_SECONDS (one entry is at most a week,
 * whatever the settings: a forgotten or backdated timer cannot bill for months).
 */
export function cappedEnd(startedAt: string, endedAt: string, hours: number): string {
  const maxHours = MAX_ENTRY_SECONDS / 3600;
  const h = hours > 0 ? Math.min(hours, maxHours) : maxHours;
  const limit = new Date(startedAt).getTime() + h * 3_600_000;
  return new Date(Math.min(new Date(endedAt).getTime(), limit)).toISOString();
}

/**
 * Ends the user's running timer if it has exceeded their limit. `knownHours` is the
 * limit when the caller already has it (Identity.autoStopHours of the signed-in login,
 * read with the session), which saves a query; otherwise it is read here.
 */
export async function autoStopExpired(env: Env, userId: string, knownHours?: number): Promise<void> {
  const hours = knownHours ?? (await getAutoStopHours(env, userId));
  if (hours <= 0) return;
  const { results } = await env.DB.prepare(
    "SELECT id, started_at FROM time_entries WHERE user_id = ? AND ended_at IS NULL",
  )
    .bind(userId)
    .all<{ id: string; started_at: string }>();
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  for (const running of results) {
    const limitMs = new Date(running.started_at).getTime() + hours * 3_600_000;
    if (now <= limitMs) continue;
    stmts.push(
      env.DB.prepare(
        "UPDATE time_entries SET ended_at = ?, duration_seconds = ? WHERE id = ? AND ended_at IS NULL",
      ).bind(new Date(limitMs).toISOString(), hours * 3600, running.id),
    );
  }
  if (stmts.length > 0) await env.DB.batch(stmts);
}
