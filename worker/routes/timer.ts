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
import { isParallelTimersEnabled } from "./settings.ts";
import { periodWindow } from "./timesheet.ts";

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

/** Hard cap on simultaneous running timers per login when parallel_timers is enabled. */
export const MAX_PARALLEL_TIMERS = 10;

function findRunningEntryForTask(env: Env, userId: string, taskId: string): Promise<TimeEntry | null> {
  return env.DB.prepare(
    `SELECT id, task_id, user_id, started_at, ended_at, duration_seconds
       FROM time_entries WHERE user_id = ? AND task_id = ? AND ended_at IS NULL
      ORDER BY started_at DESC LIMIT 1`,
  )
    .bind(userId, taskId)
    .first<TimeEntry>();
}

/**
 * Starts a timer on a task at `now`. When `parallel_timers` is off (the default) or
 * `opts.forceSingle` is set, any other running timer for the user is stopped first.
 * When `parallel_timers` is on, other tasks keep running and starting an already-running
 * task returns its open entry as-is. Shared with Pomodoro focus.
 */
export async function openEntry(
  env: Env,
  userId: string,
  taskId: string,
  now: string,
  opts?: { forceSingle?: boolean },
): Promise<{ entry: TimeEntry; stopped: TimeEntry | null }> {
  const parallel = !opts?.forceSingle && (await isParallelTimersEnabled(env, userId));
  const id = newId();
  const snap = await rateSnapshot(env, taskId);
  const insert = env.DB.prepare(
    "INSERT INTO time_entries (id, task_id, user_id, started_at, ended_at, duration_seconds, rate_minor, currency) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)",
  ).bind(id, taskId, userId, now, snap.rate_minor, snap.currency);

  let stopped: TimeEntry | null = null;
  if (parallel) {
    const existing = await findRunningEntryForTask(env, userId, taskId);
    if (existing) return { entry: existing, stopped: null };
    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ? AND ended_at IS NULL",
    )
      .bind(userId)
      .first<{ n: number }>();
    if ((countRow?.n ?? 0) >= MAX_PARALLEL_TIMERS) {
      throw new HttpError(409, `At most ${MAX_PARALLEL_TIMERS} timers can run at the same time`);
    }
    try {
      await insert.run();
    } catch (e) {
      if (isUniqueViolation(e)) {
        const raced = await findRunningEntryForTask(env, userId, taskId);
        if (raced) return { entry: raced, stopped: null };
        throw new HttpError(409, "Another timer was started at the same time");
      }
      throw e;
    }
  } else {
    // Single-timer mode: stop any running entries first, then insert. The unique index
    // idx_time_entries_one_running_per_task prevents two open entries on the same task;
    // after insert we also close any concurrent open entry on another task so at most
    // one timer remains running for this login.
    for (let attempt = 0; ; attempt++) {
      const current = await findRunningEntry(env, userId);
      if (current && current.task_id === taskId && current.started_at === now) {
        return { entry: current, stopped };
      }
      if (current) {
        while (true) {
          const s = await stopRunningForUser(env, userId, now);
          if (!s) break;
          stopped = s;
        }
      }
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
    // If another request opened a timer on a different task in parallel with our insert,
    // close all open entries other than the newest one so single-timer mode holds.
    const { results: others } = await env.DB.prepare(
      `SELECT id, started_at FROM time_entries
        WHERE user_id = ? AND ended_at IS NULL
        ORDER BY started_at DESC, id DESC`,
    )
      .bind(userId)
      .all<{ id: string; started_at: string }>();
    if (others.length > 1) {
      const hours = await getAutoStopHours(env, userId);
      const stmts = others.slice(1).map((extra) => {
        let end = cappedEnd(extra.started_at, now, hours);
        if (end < extra.started_at) end = extra.started_at;
        return env.DB.prepare(
          "UPDATE time_entries SET ended_at = ?, duration_seconds = ? WHERE id = ? AND ended_at IS NULL",
        ).bind(end, durationSeconds(extra.started_at, end), extra.id);
      });
      await env.DB.batch(stmts);
      if (others[0].id !== id) {
        throw new HttpError(409, "Another timer was started at the same time");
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
  client_id?: string | null;
  client_name?: string | null;
  elapsed_seconds: number;
}

/**
 * All of the actor's running timers (one in single-timer mode, possibly several when
 * parallel_timers is enabled). Filtered by visibleBoards so a stray entry on a hidden
 * board can never leak.
 */
export async function findActiveTimers(env: Env, who: Identity): Promise<ActiveTimer[]> {
  await autoStopExpired(env, who.actorId, who.autoStopHours);
  const vis = visibleBoards(who, "b");
  const { results } = await env.DB.prepare(
    `SELECT te.id AS entry_id, te.started_at, t.id AS task_id, t.title AS task_title,
            b.id AS board_id, b.name AS board_name, cl.id AS client_id, cl.name AS client_name
       FROM time_entries te JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id
       LEFT JOIN clients cl ON cl.id = b.client_id
      WHERE te.user_id = ? AND te.ended_at IS NULL AND ${vis.sql}
      ORDER BY te.started_at ASC`,
  )
    .bind(who.actorId, ...vis.binds)
    .all<Omit<ActiveTimer, "elapsed_seconds">>();
  const now = Date.now();
  return results.map((row) => ({
    ...row,
    elapsed_seconds: Math.max(0, Math.round((now - new Date(row.started_at).getTime()) / 1000)),
  }));
}

/**
 * The actor's running timer, if any (the first one when several are running).
 * Shared by GET /api/timer/active and the MCP get_active_timer tool.
 */
export async function findActiveTimer(env: Env, who: Identity): Promise<ActiveTimer | null> {
  const all = await findActiveTimers(env, who);
  return all[0] ?? null;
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
  const timers = await findActiveTimers(env, who);
  return json({ active: timers[0] ?? null, timers });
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

/** Longest period of GET /api/time-entries, in days. */
const MAX_OWN_ENTRIES_DAYS = 92;

/**
 * GET /api/time-entries?start=&end=&tzOffset= - the caller's OWN finished entries that
 * started in the period, with their task, board and client (the phone app's day view).
 * Colleagues' entries are never here, whatever the role; no money.
 */
export async function listOwnEntries(url: URL, who: Identity, env: Env): Promise<Response> {
  await autoStopExpired(env, who.actorId, who.autoStopHours);
  const { startBoundary, endBoundary } = periodWindow(url);
  if (Date.parse(endBoundary) - Date.parse(startBoundary) > MAX_OWN_ENTRIES_DAYS * 86_400_000) {
    throw new HttpError(400, `The period can be at most ${MAX_OWN_ENTRIES_DAYS} days`);
  }
  const vis = visibleBoards(who, "b");
  const { results } = await env.DB.prepare(
    `SELECT te.id, te.task_id, te.user_id, te.started_at, te.ended_at, te.duration_seconds,
            t.title AS task_title, b.id AS board_id, b.name AS board_name,
            cl.id AS client_id, cl.name AS client_name, cl.color AS client_color
       FROM time_entries te
       JOIN tasks t   ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b  ON b.id = c.board_id
       LEFT JOIN clients cl ON cl.id = b.client_id
      WHERE te.user_id = ? AND te.ended_at IS NOT NULL
        AND te.started_at >= ? AND te.started_at < ? AND ${vis.sql}
      ORDER BY te.started_at ASC
      LIMIT 5000`,
  )
    .bind(who.actorId, startBoundary, endBoundary, ...vis.binds)
    .all();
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
