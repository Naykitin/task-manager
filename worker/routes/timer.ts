import type { Env } from "../env.ts";
import type { TimeEntry } from "../../shared/types.ts";
import { assertTaskVisible, assertTimeEntryAccess } from "../db.ts";
import type { Identity } from "../auth.ts";
import { requireCan, visibleBoards } from "../permissions.ts";
import { HttpError, isUniqueViolation, json, newId, nowIso, readJson } from "../util.ts";
import { autoStopExpired, cappedEnd, getAutoStopHours } from "../lib/autostop.ts";
import { clearPomodoroSession } from "../lib/pomodoro.ts";
import { taskInScope } from "../lib/scope.ts";
import { entryProblem, MAX_ENTRY_SECONDS } from "../lib/timeBounds.ts";
import { teamActivityEnabled } from "../lib/flags.ts";

function durationSeconds(startedAt: string, endedAt: string): number {
  const secs = Math.round(
    (new Date(endedAt).getTime() - new Date(startedAt).getTime()) / 1000,
  );
  return Math.max(0, secs);
}

/** Parses and normalizes a required ISO date string field. */
function parseIsoDate(value: unknown, field: string): string {
  if (typeof value !== "string" || Number.isNaN(new Date(value).getTime())) {
    throw new HttpError(400, `${field} must be a valid date`);
  }
  return new Date(value).toISOString();
}

/** The client's rate in force right now for a task's board (null/null if none). */
async function rateSnapshot(
  env: Env,
  taskId: string,
): Promise<{ rate_minor: number | null; currency: string | null }> {
  const row = await env.DB.prepare(
    `SELECT cl.rate_minor, cl.currency
       FROM tasks t
       JOIN columns c  ON c.id = t.column_id
       JOIN boards b   ON b.id = c.board_id
       JOIN clients cl ON cl.id = b.client_id
      WHERE t.id = ?`,
  )
    .bind(taskId)
    .first<{ rate_minor: number | null; currency: string }>();
  if (!row || row.rate_minor === null) return { rate_minor: null, currency: null };
  return row;
}

/**
 * Stop whatever timer the user currently has running. Returns it if any; null means
 * nothing is running. If a simultaneous request closed the entry first, look again
 * (the other request may have started a new one), so loops that stop "until null"
 * never leave a timer behind.
 */
export async function stopRunningForUser(
  env: Env,
  userId: string,
  endedAt: string,
): Promise<TimeEntry | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const running = await findRunningEntry(env, userId);
    if (!running) return null;

    let end = cappedEnd(running.started_at, endedAt, await getAutoStopHours(env, userId));
    // A start that lost a race stops a timer begun a moment after its own `now`.
    if (end < running.started_at) end = running.started_at;
    const duration = durationSeconds(running.started_at, end);
    // Only if still running: a simultaneous stop must not move the end it already wrote.
    const res = await env.DB.prepare(
      "UPDATE time_entries SET ended_at = ?, duration_seconds = ? WHERE id = ? AND ended_at IS NULL",
    )
      .bind(end, duration, running.id)
      .run();
    if (res.meta.changes) return { ...running, ended_at: end, duration_seconds: duration };
  }
  throw new HttpError(409, "The timer is being changed by another request, try again");
}

function findRunningEntry(env: Env, userId: string): Promise<TimeEntry | null> {
  return env.DB.prepare(
    `SELECT id, task_id, user_id, started_at, ended_at, duration_seconds
       FROM time_entries WHERE user_id = ? AND ended_at IS NULL
      ORDER BY started_at DESC LIMIT 1`,
  )
    .bind(userId)
    .first<TimeEntry>();
}

/**
 * Starts a timer on a task at `now`, first stopping whatever the user had
 * running (a single active timer is enforced). Shared with Pomodoro focus.
 */
export async function openEntry(
  env: Env,
  userId: string,
  taskId: string,
  now: string,
): Promise<{ entry: TimeEntry; stopped: TimeEntry | null }> {
  const id = newId();
  const snap = await rateSnapshot(env, taskId);
  const insert = env.DB.prepare(
    "INSERT INTO time_entries (id, task_id, user_id, started_at, ended_at, duration_seconds, rate_minor, currency) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)",
  ).bind(id, taskId, userId, now, snap.rate_minor, snap.currency);

  // The unique index idx_time_entries_one_running (0024) allows one open entry per login.
  // Two simultaneous starts can both find nothing to stop; the loser's insert is refused
  // and it stops the winner's timer and tries again, so the later start wins, as it
  // would one after the other.
  let stopped: TimeEntry | null = null;
  for (let attempt = 0; ; attempt++) {
    // The same start already landed (two Pomodoro auto-advances at once): keep it
    // instead of stopping it at zero length and opening a copy.
    const current = await findRunningEntry(env, userId);
    if (current && current.task_id === taskId && current.started_at === now) {
      return { entry: current, stopped };
    }
    stopped = (await stopRunningForUser(env, userId, now)) ?? stopped;
    try {
      await insert.run();
      break;
    } catch (e) {
      if (!isUniqueViolation(e) || attempt >= 2) {
        if (isUniqueViolation(e)) throw new HttpError(409, "Another timer was started at the same time");
        throw e;
      }
    }
  }

  // The caller's visibility was checked before this call; if the board turned private (or
  // left their client list) in between, take the entry back instead of leaving a timer
  // running on something they cannot see (and could not stop).
  if (!(await taskInScope(env, userId, taskId, { track: true }))) {
    await env.DB.prepare("DELETE FROM time_entries WHERE id = ?").bind(id).run();
    throw new HttpError(404, "Task not found");
  }

  const entry: TimeEntry = {
    id,
    task_id: taskId,
    user_id: userId,
    started_at: now,
    ended_at: null,
    duration_seconds: null,
  };
  return { entry, stopped };
}

export interface ActiveTimer {
  entry_id: string;
  started_at: string;
  task_id: string;
  task_title: string;
  board_id: string;
  board_name: string;
  elapsed_seconds: number;
}

/**
 * The actor's running timer, if any. The entry is found by actor; the board is
 * filtered by visibleBoards so a stray entry on a board of another account, or
 * one hidden from a narrowed member, can never leak. Shared by GET /api/timer/active and the MCP
 * get_active_timer tool.
 */
export async function findActiveTimer(env: Env, who: Identity): Promise<ActiveTimer | null> {
  await autoStopExpired(env, who.actorId, who.autoStopHours);
  // Only boards the caller may see: a timer left on a hidden board is never shown.
  const vis = visibleBoards(who, "b");
  const row = await env.DB.prepare(
    `SELECT te.id AS entry_id, te.started_at, t.id AS task_id, t.title AS task_title,
            b.id AS board_id, b.name AS board_name
       FROM time_entries te JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id
      WHERE te.user_id = ? AND te.ended_at IS NULL AND ${vis.sql}
      ORDER BY te.started_at DESC LIMIT 1`,
  )
    .bind(who.actorId, ...vis.binds)
    .first<Omit<ActiveTimer, "elapsed_seconds">>();
  if (!row) return null;
  const elapsed = Math.round((Date.now() - new Date(row.started_at).getTime()) / 1000);
  return { ...row, elapsed_seconds: elapsed };
}

export interface TeamTimer {
  /** Owner only, like started_at and elapsed_seconds: members learn who is on which task, not since when. */
  entry_id?: string;
  user_id: string;
  email: string;
  name: string | null;
  avatar: string | null;
  avatar_tone: string | null;
  started_at?: string;
  elapsed_seconds?: number;
  task_id: string;
  task_title: string;
  board_id: string;
  board_name: string;
  client_name: string | null;
}

/**
 * Who else in the account is tracking right now (the caller's own timer is
 * findActiveTimer). Only logins of this account, only boards the caller may see
 * (a narrowed member never learns about work on hidden clients, a private board
 * stays private), and nothing for viewers (they never see who tracked what) or for
 * members while the owner has switched members_see_activity off.
 */
export async function findTeamTimers(env: Env, who: Identity): Promise<TeamTimer[]> {
  if (!teamActivityEnabled(env) || !who.seesActivity) return [];
  // Auto-stop is lazy (it runs when a timer is read): apply each colleague's own
  // limit first, so a forgotten timer is not shown as still running.
  const open = await env.DB.prepare(
    `SELECT DISTINCT te.user_id FROM time_entries te
       JOIN users u ON u.id = te.user_id AND (u.id = ?1 OR u.account_id = ?1)
      WHERE te.ended_at IS NULL AND te.user_id <> ?2 LIMIT 20`,
  )
    .bind(who.accountId, who.actorId)
    .all<{ user_id: string }>();
  for (const o of open.results) await autoStopExpired(env, o.user_id);
  const vis = visibleBoards(who, "b");
  const { results } = await env.DB.prepare(
    `SELECT te.id AS entry_id, te.user_id, u.email, u.display_name AS name, u.avatar, u.avatar_tone,
            te.started_at, t.id AS task_id, t.title AS task_title,
            b.id AS board_id, b.name AS board_name, cl.name AS client_name
       FROM time_entries te
       JOIN users u ON u.id = te.user_id AND (u.id = ?1 OR u.account_id = ?1)
       JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
       LEFT JOIN clients cl ON cl.id = b.client_id
      WHERE te.ended_at IS NULL AND te.user_id <> ?2 AND ${vis.sql}
      ORDER BY te.started_at ASC
      LIMIT 50`,
  )
    .bind(who.accountId, who.actorId, ...vis.binds)
    .all<Required<Omit<TeamTimer, "elapsed_seconds">>>();
  const now = Date.now();
  // The point is that two people do not take the same task (coordination), so members
  // get who and which task only. When and for how long stays with the owner, who sees
  // everyone's time anyway (register item 14: less data than a live clock).
  if (who.role !== "owner") {
    return results.map(({ entry_id: _e, started_at: _s, ...r }) => r);
  }
  return results.map((r) => ({
    ...r,
    elapsed_seconds: Math.max(0, Math.round((now - new Date(r.started_at).getTime()) / 1000)),
  }));
}

/** GET /api/timer/team (404 while TEAM_ACTIVITY is off, like a route that does not exist) */
export async function getTeamTimers(who: Identity, env: Env): Promise<Response> {
  if (!teamActivityEnabled(env)) throw new HttpError(404, "Not found");
  return json({ running: await findTeamTimers(env, who) });
}

/** GET /api/timer/active */
export async function getActiveTimer(who: Identity, env: Env): Promise<Response> {
  return json({ active: await findActiveTimer(env, who) });
}

/** POST /api/tasks/:id/timer/start */
export async function startTimer(
  taskId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "time:track");
  await assertTaskVisible(env, who, taskId);
  // Starting a timer by hand ends the caller's Pomodoro session.
  await clearPomodoroSession(env, who.actorId);
  const { entry, stopped } = await openEntry(env, who.actorId, taskId, nowIso());
  return json({ entry, stopped }, { status: 201 });
}

/** POST /api/tasks/:id/timer/stop */
export async function stopTimer(
  taskId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "time:track");
  const userId = who.actorId;
  await assertTaskVisible(env, who, taskId);
  await clearPomodoroSession(env, userId);
  const now = nowIso();

  const running = await env.DB.prepare(
    `SELECT id, task_id, user_id, started_at, ended_at, duration_seconds
       FROM time_entries WHERE task_id = ? AND user_id = ? AND ended_at IS NULL
      ORDER BY started_at DESC LIMIT 1`,
  )
    .bind(taskId, userId)
    .first<TimeEntry>();
  if (!running) throw new HttpError(409, "No running timer for this task");

  const endedAt = cappedEnd(running.started_at, now, who.autoStopHours);
  const duration = durationSeconds(running.started_at, endedAt);
  const res = await env.DB.prepare(
    "UPDATE time_entries SET ended_at = ?, duration_seconds = ? WHERE id = ? AND ended_at IS NULL",
  )
    .bind(endedAt, duration, running.id)
    .run();
  if (!res.meta.changes) throw new HttpError(409, "No running timer for this task");

  const entry: TimeEntry = {
    ...running,
    ended_at: endedAt,
    duration_seconds: duration,
  };
  return json({ entry });
}

/**
 * GET /api/tasks/:id/time-entries — every member's entries (each carries user_id).
 * Without seesActivity (a viewer, or a member while the owner hides colleagues'
 * activity) only the caller's own entries: others' rows would show who is working
 * on the task and for how long.
 */
export async function listTimeEntries(
  taskId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  await assertTaskVisible(env, who, taskId);
  const { results } = await env.DB.prepare(
    // A colleague's OPEN entry says who is tracking this task right now and since when:
    // only the owner sees it, and only while colleagues' activity is switched on
    // (lib/flags.ts). Members learn who is on a task from the card marker, never since
    // when. Finished entries as before.
    `SELECT id, task_id, user_id, started_at, ended_at, duration_seconds
       FROM time_entries
      WHERE task_id = ?1 AND (?2 = 1 OR user_id = ?3)
        AND (?4 = 1 OR ended_at IS NOT NULL OR user_id = ?3)
      ORDER BY started_at DESC`,
  )
    .bind(taskId, who.seesActivity ? 1 : 0, who.actorId, teamActivityEnabled(env) && who.role === "owner" ? 1 : 0)
    .all<TimeEntry>();
  return json({ entries: results });
}

/** POST /api/tasks/:id/time-entries — manually log a completed entry. */
export async function createManualEntry(
  req: Request,
  taskId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "time:track");
  const userId = who.actorId;
  await assertTaskVisible(env, who, taskId);
  const body = await readJson<{ started_at?: string; ended_at?: string }>(req);
  const startedAt = parseIsoDate(body.started_at, "started_at");
  const endedAt = parseIsoDate(body.ended_at, "ended_at");
  const problem = entryProblem(Date.parse(startedAt), Date.parse(endedAt));
  if (problem) throw new HttpError(400, problem);

  const id = newId();
  const duration = durationSeconds(startedAt, endedAt);
  const snap = await rateSnapshot(env, taskId);
  await env.DB.prepare(
    "INSERT INTO time_entries (id, task_id, user_id, started_at, ended_at, duration_seconds, rate_minor, currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, taskId, userId, startedAt, endedAt, duration, snap.rate_minor, snap.currency)
    .run();

  const entry: TimeEntry = {
    id,
    task_id: taskId,
    user_id: userId,
    started_at: startedAt,
    ended_at: endedAt,
    duration_seconds: duration,
  };
  return json({ entry }, { status: 201 });
}

/**
 * PATCH /api/time-entries/:id — correct a running or completed entry's
 * start/end time (e.g. after forgetting to stop the timer).
 */
export async function updateTimeEntry(
  req: Request,
  entryId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  await assertTimeEntryAccess(env, who, entryId);
  const body = await readJson<{ started_at?: string; ended_at?: string }>(req);
  if (body.started_at === undefined && body.ended_at === undefined) {
    throw new HttpError(400, "Nothing to update");
  }

  // Read -> write only if unchanged: a stop landing in between (another tab, auto-stop,
  // a role change) must not be undone by writing back the open end this request read.
  for (let attempt = 0; ; attempt++) {
    const current = await env.DB.prepare(
      "SELECT started_at, ended_at FROM time_entries WHERE id = ?",
    )
      .bind(entryId)
      .first<{ started_at: string; ended_at: string | null }>();
    if (!current) throw new HttpError(404, "Time entry not found");

    const startedAt =
      body.started_at !== undefined
        ? parseIsoDate(body.started_at, "started_at")
        : current.started_at;
    const endedAt =
      body.ended_at !== undefined
        ? parseIsoDate(body.ended_at, "ended_at")
        : current.ended_at;

    if (endedAt) {
      const problem = entryProblem(Date.parse(startedAt), Date.parse(endedAt));
      if (problem) throw new HttpError(400, problem);
    } else if (Date.parse(startedAt) > Date.now() + 60_000 || Date.parse(startedAt) < Date.now() - MAX_ENTRY_SECONDS * 1000) {
      // A running entry: its start may not move into the future, nor further back than
      // one entry may last (a backdated timer would bill for years when stopped).
      throw new HttpError(400, "started_at of a running timer must be within the last 7 days");
    }

    const duration = endedAt ? durationSeconds(startedAt, endedAt) : null;
    const res = await env.DB.prepare(
      `UPDATE time_entries SET started_at = ?, ended_at = ?, duration_seconds = ?
        WHERE id = ? AND started_at IS ? AND ended_at IS ?`,
    )
      .bind(startedAt, endedAt, duration, entryId, current.started_at, current.ended_at)
      .run();
    if (res.meta.changes) break;
    if (attempt >= 2) throw new HttpError(409, "This entry is being changed elsewhere, try again");
  }

  const entry = await env.DB.prepare(
    `SELECT id, task_id, user_id, started_at, ended_at, duration_seconds
       FROM time_entries WHERE id = ?`,
  )
    .bind(entryId)
    .first<TimeEntry>();
  return json({ entry });
}

/** DELETE /api/time-entries/:id */
export async function deleteTimeEntry(
  entryId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  await assertTimeEntryAccess(env, who, entryId);
  await env.DB.prepare("DELETE FROM time_entries WHERE id = ?")
    .bind(entryId)
    .run();
  return json({ ok: true });
}
