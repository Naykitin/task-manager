import type { Env } from "../env.ts";
import { nowIso } from "../util.ts";
import { stopRunningForUser } from "../routes/timer.ts";

/**
 * When a member's or viewer's client list shrinks, or a board changes client,
 * a timer (or Pomodoro) they have running on a task they can no longer see must
 * not keep ticking on something hidden from them. Stops every such timer in the
 * account (or only `onlyUserId`'s) and drops their Pomodoro session, like
 * removing a member does. Mirrors identityFromRow: a member is narrowed when
 * viewer_scope is 'selected'; anyone else (a viewer) unless it is 'all'.
 * Time entries stay, they just end.
 */
/** SQL: this users row is limited to a client list (mirrors identityFromRow / isNarrowed). */
const NARROWED = `(CASE WHEN u.role = 'member' THEN u.viewer_scope IS 'selected'
                         ELSE u.viewer_scope IS NOT 'all' END)`;

/**
 * Is `boardId` visible to `userId`? True for owners and for anyone not narrowed;
 * a narrowed login needs the board's client in their list. Used where only an
 * actor id is at hand (a Pomodoro session that outlived a change of scope).
 */
export async function boardInScope(env: Env, userId: string, boardId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 FROM users u
      WHERE u.id = ?1
        AND (u.account_id IS NULL
             OR NOT ${NARROWED}
             OR EXISTS (SELECT 1 FROM boards b
                         WHERE b.id = ?2
                           AND b.client_id IN (SELECT vc.client_id FROM viewer_clients vc WHERE vc.user_id = u.id)))`,
  )
    .bind(userId, boardId)
    .first();
  return row !== null;
}

export async function stopTimersOutsideScope(
  env: Env,
  accountId: string,
  onlyUserId?: string,
): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT u.id AS user_id
       FROM time_entries te
       JOIN users u ON u.id = te.user_id
       JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE te.ended_at IS NULL
        AND u.account_id = ?1
        ${onlyUserId ? "AND u.id = ?2" : ""}
        AND ${NARROWED}
        AND (b.client_id IS NULL
             OR b.client_id NOT IN (SELECT vc.client_id FROM viewer_clients vc WHERE vc.user_id = u.id))`,
  )
    .bind(...(onlyUserId ? [accountId, onlyUserId] : [accountId]))
    .all<{ user_id: string }>();
  const now = nowIso();
  for (const r of results) {
    for (let i = 0; i < 5; i++) {
      if (!(await stopRunningForUser(env, r.user_id, now))) break;
    }
    await env.DB.prepare("DELETE FROM pomodoro_sessions WHERE user_id = ?").bind(r.user_id).run();
  }
  // A Pomodoro session in a break or paused has no open entry but still points at the task.
  await env.DB.prepare(
    `DELETE FROM pomodoro_sessions
      WHERE user_id IN (SELECT u.id FROM users u WHERE u.account_id = ?1 ${onlyUserId ? "AND u.id = ?2" : ""} AND ${NARROWED})
        AND task_id IN (
          SELECT t.id FROM tasks t
            JOIN columns c ON c.id = t.column_id
            JOIN boards b ON b.id = c.board_id
            JOIN users u2 ON u2.id = pomodoro_sessions.user_id
           WHERE b.client_id IS NULL
              OR b.client_id NOT IN (SELECT vc.client_id FROM viewer_clients vc WHERE vc.user_id = u2.id))`,
  )
    .bind(...(onlyUserId ? [accountId, onlyUserId] : [accountId]))
    .run();
}
