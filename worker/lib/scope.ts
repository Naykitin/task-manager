import type { Env } from "../env.ts";
import { nowIso } from "../util.ts";
import { cappedEnd, getAutoStopHours } from "./autostop.ts";

// What a member or viewer may NOT see, in SQL, for code that has only ids at
// hand (the request path uses visibleBoards in permissions.ts). The rules are
// the same: a board is hidden from a login in the owner's account when it is
// private, or when the login is limited to a client list that lacks the
// board's client. "Limited" mirrors identityFromRow / isNarrowed: a member is
// limited when viewer_scope is 'selected'; anyone else (a viewer) unless it is
// 'all'.

/** SQL: the `users u` row is limited to a client list. */
const NARROWED = `(CASE WHEN u.role = 'member' THEN u.viewer_scope IS 'selected'
                         ELSE u.viewer_scope IS NOT 'all' END)`;

/** SQL: board `b` is hidden from login `u` (an account member or viewer). */
const HIDDEN = `(b.private = 1
                 OR (${NARROWED}
                     AND (b.client_id IS NULL
                          OR b.client_id NOT IN (SELECT vc.client_id FROM viewer_clients vc WHERE vc.user_id = u.id))))`;

/**
 * SQL: login `u` may see board `b`: it is a board of their account, and they own the
 * account or it is not hidden from them. With `track`, they must also be able to track
 * time (the owner or a member, not a viewer): a role change racing a timer start.
 */
const SEES = (track: boolean) => `(b.user_id = COALESCE(u.account_id, u.id)
               AND (u.account_id IS NULL OR (NOT ${HIDDEN}${track ? " AND u.role = 'member'" : ""})))`;

/**
 * Is `boardId` visible to `userId`? Owners see their own boards; anyone else
 * needs a shared board whose client is in their list when they are limited.
 * Used where only an actor id is at hand (a Pomodoro session that outlived a
 * change of scope). `track`: also able to track time there.
 */
export async function boardInScope(env: Env, userId: string, boardId: string, opts: { track?: boolean } = {}): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 FROM users u
      WHERE u.id = ?1
        AND EXISTS (SELECT 1 FROM boards b WHERE b.id = ?2 AND ${SEES(!!opts.track)})`,
  )
    .bind(userId, boardId)
    .first();
  return row !== null;
}

/** Is the task on a board `userId` may see (and, with `track`, track time on)? */
export async function taskInScope(env: Env, userId: string, taskId: string, opts: { track?: boolean } = {}): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 FROM users u
      WHERE u.id = ?1
        AND EXISTS (SELECT 1 FROM tasks t
                      JOIN columns c ON c.id = t.column_id
                      JOIN boards b ON b.id = c.board_id
                     WHERE t.id = ?2 AND ${SEES(!!opts.track)})`,
  )
    .bind(userId, taskId)
    .first();
  return row !== null;
}

/**
 * When a member's or viewer's client list shrinks, a board changes client or
 * becomes private, a client is deleted or a task moves to another board, a
 * timer (or Pomodoro) someone has running on a task they can no longer see must
 * not keep ticking on something hidden from them. Stops every such timer in the
 * account (or only `onlyUserId`'s) and drops their Pomodoro session, like
 * removing a member does. Time entries stay, they just end.
 *
 * A viewer's timer stops too: a viewer cannot track time (a demotion racing a start).
 *
 * For the same reason it unassigns tasks from people who can no longer see
 * them, or who became viewers (a viewer cannot work on a task).
 */
export async function stopTimersOutsideScope(
  env: Env,
  accountId: string,
  onlyUserId?: string,
): Promise<void> {
  const binds = onlyUserId ? [accountId, onlyUserId] : [accountId];
  const { results } = await env.DB.prepare(
    `SELECT te.id AS entry_id, te.started_at AS started_at, u.id AS user_id
       FROM time_entries te
       JOIN users u ON u.id = te.user_id
       JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE te.ended_at IS NULL
        AND u.account_id = ?1
        ${onlyUserId ? "AND u.id = ?2" : ""}
        AND (u.role IS NOT 'member' OR ${HIDDEN})`,
  )
    .bind(...binds)
    .all<{ entry_id: string; started_at: string; user_id: string }>();
  const now = nowIso();
  const hoursCache = new Map<string, number>();
  const affectedUsers = new Set<string>();
  const stmts: D1PreparedStatement[] = [];
  for (const r of results) {
    let hours = hoursCache.get(r.user_id);
    if (hours === undefined) {
      hours = await getAutoStopHours(env, r.user_id);
      hoursCache.set(r.user_id, hours);
    }
    let end = cappedEnd(r.started_at, now, hours);
    if (end < r.started_at) end = r.started_at;
    const duration = Math.max(0, Math.round((Date.parse(end) - Date.parse(r.started_at)) / 1000));
    stmts.push(
      env.DB.prepare(
        "UPDATE time_entries SET ended_at = ?, duration_seconds = ? WHERE id = ? AND ended_at IS NULL",
      ).bind(end, duration, r.entry_id),
    );
    affectedUsers.add(r.user_id);
  }
  for (const uid of affectedUsers) {
    stmts.push(env.DB.prepare("DELETE FROM pomodoro_sessions WHERE user_id = ?").bind(uid));
  }
  if (stmts.length > 0) await env.DB.batch(stmts);
  // A Pomodoro session in a break or paused has no open entry but still points at the task.
  await env.DB.prepare(
    `DELETE FROM pomodoro_sessions
      WHERE user_id IN (SELECT u.id FROM users u WHERE u.account_id = ?1 ${onlyUserId ? "AND u.id = ?2" : ""})
        AND EXISTS (
          SELECT 1 FROM tasks t
            JOIN columns c ON c.id = t.column_id
            JOIN boards b ON b.id = c.board_id
            JOIN users u ON u.id = pomodoro_sessions.user_id
           WHERE t.id = pomodoro_sessions.task_id AND (u.role IS NOT 'member' OR ${HIDDEN}))`,
  )
    .bind(...binds)
    .run();
  await env.DB.prepare(
    `UPDATE tasks SET assignee_id = NULL
      WHERE assignee_id IN (SELECT u.id FROM users u WHERE u.account_id = ?1 ${onlyUserId ? "AND u.id = ?2" : ""})
        AND EXISTS (
          SELECT 1 FROM columns c
            JOIN boards b ON b.id = c.board_id
            JOIN users u ON u.id = tasks.assignee_id
           WHERE c.id = tasks.column_id AND (u.role IS NOT 'member' OR ${HIDDEN}))`,
  )
    .bind(...binds)
    .run();
}
