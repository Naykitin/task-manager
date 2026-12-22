import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import { ACCOUNT_TASK_COUNT, isTaskLimitViolation, taskLimitError, taskQuota, type TaskQuota } from "../plan.ts";
import type {
  ProjectSnapshot,
  ProjectSnapshotBoard,
  Task,
  TaskLink,
  TaskLinkView,
} from "../../shared/types.ts";
import { assertColumnVisible, assertTaskVisible } from "../db.ts";
import { can, ownHoursOnly, requireCan, visibleBoards } from "../permissions.ts";
import { stopTimersOutsideScope } from "../lib/scope.ts";
import {
  cleanLine,
  HttpError,
  json,
  newId,
  nowIso,
  readJson,
  requireString,
} from "../util.ts";
import { listItems } from "./checklist.ts";
import { baseOf, casUpdate, conflictBody, type FieldWrite } from "../lib/editConflict.ts";
import { autoStopExpired } from "../lib/autostop.ts";
import { assigneeColumn, boardOfColumn, boardOfTask, checkAssignee } from "../lib/assignee.ts";

/**
 * Longest task description (characters, ~7 pages). The database is shared by every
 * account: without a cap one account could fill it with a few thousand huge rows.
 */
export const MAX_DESCRIPTION = 20_000;

/** Throws 400 when a description is over MAX_DESCRIPTION. */
export function checkDescription(d: string | null | undefined): void {
  if (d && d.length > MAX_DESCRIPTION) {
    throw new HttpError(400, `description is too long (max ${MAX_DESCRIPTION} characters)`);
  }
}

/**
 * Builds (without executing) the INSERT statement for a new task row.
 * Shared by createTask (manual, executed immediately) and applyVoiceNote
 * (ai_voice, executed as part of a single D1 batch). Every way a task is created goes
 * through here, so the description cap is checked here.
 */
export function buildInsertTaskStmt(
  env: Env,
  params: {
    id: string;
    columnId: string;
    title: string;
    description: string | null;
    position: number;
    source: Task["source"];
    originVoiceNoteId: string | null;
    /**
     * On the first task of a write: the account's task cap, checked again inside the
     * insert (parallel writes cannot pass it together). Over it, the column id becomes
     * NULL and the NOT NULL error rolls back the whole batch (isTaskLimitViolation).
     */
    quota?: TaskQuota;
  },
): D1PreparedStatement {
  checkDescription(params.description);
  if (params.quota) {
    const q = params.quota;
    return env.DB.prepare(
      `INSERT INTO tasks (id, column_id, title, description, position, source, origin_voice_note_id)
       SELECT ?, CASE WHEN ${ACCOUNT_TASK_COUNT} + ? <= ? THEN ? END, ?, ?, ?, ?, ?`,
    ).bind(
      params.id,
      q.accountId,
      q.adding,
      q.limit,
      params.columnId,
      params.title,
      params.description,
      params.position,
      params.source,
      params.originVoiceNoteId,
    );
  }
  return env.DB.prepare(
    "INSERT INTO tasks (id, column_id, title, description, position, source, origin_voice_note_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    params.id,
    params.columnId,
    params.title,
    params.description,
    params.position,
    params.source,
    params.originVoiceNoteId,
  );
}

/**
 * `who` is the caller and decides whose data this is. `actorId` is the person
 * calling; it only decides whose running timer is attached to the result.
 */
export async function createTask(
  req: Request,
  who: Identity,
  env: Env,
  actorId: string,
): Promise<Response> {
  requireCan(who, "content:write");
  const body = await readJson<{
    column_id?: string;
    title?: string;
    description?: string;
    assignee_id?: string | null;
  }>(req);
  const columnId = requireString(body.column_id, "column_id");
  const title = requireString(body.title, "title", { max: 500 , line: true });
  const description =
    typeof body.description === "string" ? body.description.trim() : null;

  await assertColumnVisible(env, who, columnId);
  const assignee =
    body.assignee_id === undefined ? null : await checkAssignee(env, who, body.assignee_id, await boardOfColumn(env, columnId));

  const posRow = await env.DB.prepare(
    "SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM tasks WHERE column_id = ?",
  )
    .bind(columnId)
    .first<{ pos: number }>();

  const id = newId();
  const quota = taskQuota(who, 1);
  try {
    await buildInsertTaskStmt(env, {
      id,
      columnId,
      title,
      description: description || null,
      position: posRow?.pos ?? 0,
      source: "manual",
      originVoiceNoteId: null,
      quota,
    }).run();
  } catch (e) {
    if (isTaskLimitViolation(e)) throw taskLimitError(who);
    throw e;
  }
  // Assignee and author of the last change (shown in an edit conflict).
  await env.DB.prepare("UPDATE tasks SET assignee_id = ?, updated_by = (SELECT id FROM users WHERE id = ?) WHERE id = ?")
    .bind(assignee, who.actorId, id)
    .run();

  const task = await loadTask(env, id, actorId, who);
  return json({ task }, { status: 201 });
}

/** A description as stored: trimmed, empty -> null. */
function normDescription(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Comparable form of a task field (base as the client sent it, stored or new). */
function normTaskField(field: string, [v]: readonly unknown[]): unknown[] {
  if (field === "description") return [normDescription(v)];
  if (field === "title") return [typeof v === "string" ? cleanLine(v) : null];
  return [typeof v === "string" && v ? v : null];
}

/**
 * GET /api/tasks/:id - one task with where it is and the columns it can move to, so a
 * native app can open a task without loading its whole board.
 */
export async function getTask(taskId: string, who: Identity, env: Env, actorId: string): Promise<Response> {
  await assertTaskVisible(env, who, taskId);
  await autoStopExpired(env, who.actorId, who.autoStopHours);
  const task = await loadTask(env, taskId, actorId, who);
  const vis = visibleBoards(who, "b");
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.name, b.id AS board_id, b.name AS board_name, b.client_id
       FROM columns own
       JOIN boards b ON b.id = own.board_id
       JOIN columns c ON c.board_id = b.id
      WHERE own.id = ? AND ${vis.sql}
      ORDER BY c.position ASC, c.name ASC`,
  )
    .bind(task.column_id, ...vis.binds)
    .all<{ id: string; name: string; board_id: string; board_name: string; client_id: string | null }>();
  const at = results[0];
  // Moved to a board they cannot see since the check above.
  if (!at) throw new HttpError(404, "Task not found");
  return json({
    task,
    board: { id: at.board_id, name: at.board_name, client_id: at.client_id },
    columns: results.map(({ id, name }) => ({ id, name })),
  });
}

/**
 * PATCH /api/tasks/:id
 * Body: { title?, description?, assignee_id?, base?, force? }
 * `base`: the values the editor started from; a field someone else changed meanwhile
 * answers 409 `edit_conflict` with the current task (lib/editConflict.ts).
 */
export async function updateTask(
  req: Request,
  taskId: string,
  who: Identity,
  env: Env,
  actorId: string,
): Promise<Response> {
  requireCan(who, "content:write");
  await assertTaskVisible(env, who, taskId);
  const body = await readJson<{
    title?: string;
    description?: string;
    assignee_id?: string | null;
    base?: unknown;
    force?: boolean;
  }>(req);
  const base = baseOf(body);
  const writes: FieldWrite[] = [];
  const add = (field: string, value: unknown) =>
    writes.push({ field, cols: [field], values: [value], base: base && field in base ? [base[field]] : undefined });
  if (body.title !== undefined) add("title", requireString(body.title, "title", { max: 500 , line: true }));
  if (body.description !== undefined) {
    const description = normDescription(body.description);
    checkDescription(description);
    add("description", description);
  }
  if (body.assignee_id !== undefined) {
    add("assignee_id", await checkAssignee(env, who, body.assignee_id, await boardOfTask(env, taskId)));
  }
  if (writes.length === 0) throw new HttpError(400, "Nothing to update");

  const r = await casUpdate(env, {
    table: "tasks",
    id: taskId,
    writes,
    force: body.force === true,
    normalize: normTaskField,
    // updated_by through users: a login removed while this request was in flight
    // leaves NULL, not a dangling id.
    extraSets: { sql: "updated_at = ?, updated_by = (SELECT id FROM users WHERE id = ?)", binds: [nowIso(), who.actorId] },
    extraCols: ["updated_by"],
  });
  if (!r.ok) {
    return json(
      conflictBody(r.conflicts, {
        // Who changed it: a login of this account, shown only to those who may see
        // colleagues' activity (the client turns the id into a name).
        updated_by: who.seesActivity ? (r.current.updated_by ?? null) : null,
        // The same login in another tab or through an AI assistant.
        updated_by_you: r.current.updated_by === who.actorId,
        task: await loadTask(env, taskId, actorId, who),
      }),
      { status: 409 },
    );
  }
  return json({ task: await loadTask(env, taskId, actorId, who) });
}

/**
 * GET /api/tasks/search?q=&board_id=&limit= — case-insensitive substring
 * match on title/description across the user's tasks.
 */
export async function searchTasks(
  url: URL,
  who: Identity,
  env: Env,
): Promise<Response> {
  const q = (url.searchParams.get("q") ?? "").trim();
  // assignee=me | none | <user id>: tasks assigned to someone (q may then be empty).
  const assigneeParam = url.searchParams.get("assignee");
  if (assigneeParam !== null && assigneeParam.length > 100) throw new HttpError(400, "assignee is too long");
  // Viewers do not see assignments, so they cannot filter by them either.
  if (assigneeParam && who.role === "viewer") throw new HttpError(403, "You do not have permission to do this");
  if (!q && !assigneeParam) throw new HttpError(400, "q or assignee is required");
  if (q.length > 200) throw new HttpError(400, "q is too long (max 200)");
  const boardId = url.searchParams.get("board_id");
  const limit = Math.min(
    Math.max(Math.trunc(Number(url.searchParams.get("limit") ?? "25")) || 25, 1),
    100,
  );
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

  const vis = visibleBoards(who, "b");
  const binds: unknown[] = [...vis.binds, like, like];
  let assigneeFilter = "";
  if (assigneeParam === "none") assigneeFilter = "AND t.assignee_id IS NULL";
  else if (assigneeParam) {
    // Only ids of this account can match: tasks are already limited to its boards.
    assigneeFilter = "AND t.assignee_id = ?";
    binds.push(assigneeParam === "me" ? who.actorId : assigneeParam);
  }
  let boardFilter = "";
  if (boardId) {
    boardFilter = "AND b.id = ?";
    binds.push(boardId);
  }
  binds.push(limit);

  const { results } = await env.DB.prepare(
    `SELECT t.id, t.title, t.description, t.updated_at, ${assigneeColumn(who)},
            c.id AS column_id, c.name AS column_name,
            b.id AS board_id, b.name AS board_name
       FROM tasks t
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE ${vis.sql}
        AND (t.title LIKE ? ESCAPE '\\' OR COALESCE(t.description, '') LIKE ? ESCAPE '\\')
        ${assigneeFilter}
        ${boardFilter}
      ORDER BY t.updated_at DESC
      LIMIT ?`,
  )
    .bind(...binds)
    .all();
  return json({ tasks: results });
}

export async function deleteTask(
  taskId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:delete");
  await assertTaskVisible(env, who, taskId);
  // Deleting a task deletes its time. Only someone who may edit anyone's time (the owner)
  // deletes other people's hours with it; a member gets 403 instead of wiping them.
  if (!can(who, "time:edit_any")) {
    const others = await env.DB.prepare("SELECT 1 FROM time_entries WHERE task_id = ? AND user_id <> ? LIMIT 1")
      .bind(taskId, who.actorId)
      .first();
    // While colleagues' activity is hidden, the refusal does not say why.
    if (others) {
      throw new HttpError(
        403,
        ownHoursOnly(who) ? "Only the account owner can delete this task" : "Other people tracked time on this task: only the account owner can delete it",
      );
    }
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM task_links WHERE from_task_id = ? OR to_task_id = ?").bind(
      taskId,
      taskId,
    ),
    env.DB.prepare("DELETE FROM time_entries WHERE task_id = ?").bind(taskId),
    env.DB.prepare("DELETE FROM task_checklist_items WHERE task_id = ?").bind(taskId),
    env.DB.prepare("DELETE FROM pomodoro_done WHERE task_id = ?").bind(taskId),
    env.DB.prepare("DELETE FROM pomodoro_sessions WHERE task_id = ?").bind(taskId),
    env.DB.prepare("DELETE FROM tasks WHERE id = ?").bind(taskId),
  ]);
  return json({ ok: true });
}

/** Gap between task positions after a renumber (room for ~10 halvings between two tasks). */
const POSITION_STEP = 1024;

/** PATCH /api/tasks/:id/move — { column_id, position: index in the column }. */
export async function moveTask(
  req: Request,
  taskId: string,
  who: Identity,
  env: Env,
  actorId: string,
): Promise<Response> {
  requireCan(who, "content:write");
  await assertTaskVisible(env, who, taskId);
  const body = await readJson<{ column_id?: string; position?: number }>(req);
  const targetColumnId = requireString(body.column_id, "column_id");
  const targetIndex =
    typeof body.position === "number" && body.position >= 0
      ? Math.floor(body.position)
      : 0;
  await assertColumnVisible(env, who, targetColumnId);

  const current = await env.DB.prepare(
    `SELECT t.column_id, c.board_id AS source_board_id,
            (SELECT board_id FROM columns WHERE id = ?) AS target_board_id
       FROM tasks t JOIN columns c ON c.id = t.column_id WHERE t.id = ?`,
  )
    .bind(targetColumnId, taskId)
    .first<{ column_id: string; source_board_id: string; target_board_id: string }>();
  if (!current) throw new HttpError(404, "Task not found");
  const sourceBoardId = current.source_board_id;
  const targetBoardId = current.target_board_id;

  // Moving a task to a board of another client moves its hours to that client's invoice
  // and shows it to that client's viewers: only the owner (who manages clients) does that.
  if (sourceBoardId !== targetBoardId && !can(who, "client:manage")) {
    const row = await env.DB.prepare(
      "SELECT (SELECT client_id FROM boards WHERE id = ?) AS src, (SELECT client_id FROM boards WHERE id = ?) AS dst",
    )
      .bind(sourceBoardId, targetBoardId)
      .first<{ src: string | null; dst: string | null }>();
    if (row && (row.src ?? null) !== (row.dst ?? null)) {
      throw new HttpError(403, "Only the account owner can move a task to another client's board");
    }
  }

  // Sparse positions: the task takes a position between its new neighbours, so a move
  // writes one row instead of renumbering both columns (a drag used to rewrite every
  // task of both columns: hundreds of writes on a big board). Only when two neighbours
  // have no room left between them is this one column renumbered with gaps of
  // POSITION_STEP. The client sends an index; order is position, then created_at.
  const rows = (
    await env.DB.prepare(
      "SELECT id, position FROM tasks WHERE column_id = ? AND id != ? ORDER BY position ASC, created_at ASC, id ASC",
    )
      .bind(targetColumnId, taskId)
      .all<{ id: string; position: number }>()
  ).results;
  const at = Math.min(targetIndex, rows.length);
  const prev = rows[at - 1];
  const next = rows[at];
  let position: number | null;
  if (!prev && !next) position = 0;
  else if (!next) position = prev.position + POSITION_STEP;
  else if (!prev) position = next.position - POSITION_STEP;
  else if (next.position - prev.position >= 2) position = Math.floor((prev.position + next.position) / 2);
  else position = null; // no room: renumber this column

  const stmts: D1PreparedStatement[] = [];
  if (position === null) {
    const order = rows.map((r) => r.id);
    order.splice(at, 0, taskId);
    order.forEach((id, i) => {
      const want = i * POSITION_STEP;
      if (id === taskId) position = want;
      else if (rows[i < at ? i : i - 1].position !== want) {
        stmts.push(env.DB.prepare("UPDATE tasks SET position = ? WHERE id = ? AND column_id = ?").bind(want, id, targetColumnId));
      }
    });
  }
  stmts.unshift(
    env.DB.prepare("UPDATE tasks SET column_id = ?, position = ?, updated_at = ? WHERE id = ?").bind(
      targetColumnId,
      position,
      nowIso(),
      taskId,
    ),
  );

  await env.DB.batch(stmts);
  // Moving to another board can take the task out of someone's client list.
  if (sourceBoardId !== targetBoardId) await stopTimersOutsideScope(env, who.accountId);
  const task = await loadTask(env, taskId, actorId, who);
  return json({ task });
}

/**
 * Full boards/columns/tasks tree for a user, plus the links between their
 * tasks. Used as project context for the AI voice-note structuring prompt.
 */
export async function getProjectSnapshot(
  env: Env,
  who: Identity,
): Promise<ProjectSnapshot> {
  // Only what the caller may see: the snapshot goes to Anthropic with their key,
  // so a hidden board must not leak into it (names, columns, tasks, links).
  const vb = visibleBoards(who, "b");
  const boardRows = await env.DB.prepare(
    `SELECT b.id, b.name FROM boards b WHERE ${vb.sql} ORDER BY b.created_at ASC`,
  )
    .bind(...vb.binds)
    .all<{ id: string; name: string }>();

  const columnRows = await env.DB.prepare(
    `SELECT c.id, c.name, c.board_id
       FROM columns c
       JOIN boards b ON b.id = c.board_id
      WHERE ${vb.sql}
      ORDER BY c.position ASC, c.name ASC`,
  )
    .bind(...vb.binds)
    .all<{ id: string; name: string; board_id: string }>();

  const taskRows = await env.DB.prepare(
    `SELECT t.id, t.column_id, t.title, t.description, t.source
       FROM tasks t
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE ${vb.sql}
      ORDER BY t.position ASC, t.created_at ASC, t.id ASC`,
  )
    .bind(...vb.binds)
    .all<{
      id: string;
      column_id: string;
      title: string;
      description: string | null;
      source: Task["source"];
    }>();

  // Only links where both ends are on boards the caller may see.
  const vf = visibleBoards(who, "bf");
  const vt = visibleBoards(who, "bt");
  const linkRows = await env.DB.prepare(
    `SELECT tl.id, tl.from_task_id, tl.to_task_id, tl.relation_type, tl.created_at
       FROM task_links tl
       JOIN tasks tf ON tf.id = tl.from_task_id
       JOIN columns cf ON cf.id = tf.column_id
       JOIN boards bf ON bf.id = cf.board_id
       JOIN tasks tt ON tt.id = tl.to_task_id
       JOIN columns ct ON ct.id = tt.column_id
       JOIN boards bt ON bt.id = ct.board_id
      WHERE ${vf.sql} AND ${vt.sql}`,
  )
    .bind(...vf.binds, ...vt.binds)
    .all<TaskLink>();

  type SnapshotColumn = ProjectSnapshotBoard["columns"][number];

  const tasksByColumn = new Map<string, SnapshotColumn["tasks"]>();
  for (const t of taskRows.results) {
    const arr = tasksByColumn.get(t.column_id) ?? [];
    arr.push({
      id: t.id,
      title: t.title,
      description: t.description,
      source: t.source,
    });
    tasksByColumn.set(t.column_id, arr);
  }

  const columnsByBoard = new Map<string, SnapshotColumn[]>();
  for (const c of columnRows.results) {
    const arr = columnsByBoard.get(c.board_id) ?? [];
    arr.push({ id: c.id, name: c.name, tasks: tasksByColumn.get(c.id) ?? [] });
    columnsByBoard.set(c.board_id, arr);
  }

  const boards: ProjectSnapshotBoard[] = boardRows.results.map((b) => ({
    id: b.id,
    name: b.name,
    columns: columnsByBoard.get(b.id) ?? [],
  }));

  return { boards, links: linkRows.results };
}

/** This task's relations to other tasks, from its own point of view. */
async function loadTaskLinks(
  env: Env,
  taskId: string,
  who: Identity | null,
): Promise<TaskLinkView[]> {
  // With a caller, both ends of a link must be on boards they can see: a
  // viewer must not learn the title of a task on a hidden board.
  const vf = who ? visibleBoards(who, "bf") : null;
  const vt = who ? visibleBoards(who, "bt") : null;
  const { results } = await env.DB.prepare(
    `SELECT tl.relation_type,
            CASE WHEN tl.from_task_id = ? THEN 'outgoing' ELSE 'incoming' END AS direction,
            CASE WHEN tl.from_task_id = ? THEN tl.to_task_id ELSE tl.from_task_id END AS task_id,
            CASE WHEN tl.from_task_id = ? THEN tt.title ELSE tf.title END AS title
       FROM task_links tl
       JOIN tasks tf ON tf.id = tl.from_task_id
       JOIN tasks tt ON tt.id = tl.to_task_id
       ${who ? "JOIN columns cf ON cf.id = tf.column_id JOIN boards bf ON bf.id = cf.board_id JOIN columns ct ON ct.id = tt.column_id JOIN boards bt ON bt.id = ct.board_id" : ""}
      WHERE (tl.from_task_id = ? OR tl.to_task_id = ?)
        ${who ? `AND ${vf!.sql} AND ${vt!.sql}` : ""}`,
  )
    .bind(taskId, taskId, taskId, taskId, taskId, ...(vf?.binds ?? []), ...(vt?.binds ?? []))
    .all<TaskLinkView>();
  return results;
}

/**
 * Load a single task with its completed-time total (everyone's time), the
 * ACTOR's own running entry (null for `actorId` null), and links.
 */
export async function loadTask(
  env: Env,
  taskId: string,
  actorId: string | null,
  who: Identity,
): Promise<Task> {
  const row = await env.DB.prepare(
    `SELECT t.id, t.column_id, t.title, t.description, t.position,
            t.created_at, t.updated_at, t.source, t.origin_voice_note_id, ${assigneeColumn(who)},
            CASE WHEN ?1 IS NULL THEN t.tracked_seconds
                 ELSE (SELECT COALESCE(SUM(te.duration_seconds), 0) FROM time_entries te
                        WHERE te.task_id = t.id AND te.ended_at IS NOT NULL AND te.user_id = ?1) END AS total_seconds
       FROM tasks t
      WHERE t.id = ?2`,
  )
    // Everyone's total is stored on the task (migrations/0029); ownHoursOnly sums the member's own.
    .bind(ownHoursOnly(who) ? who.actorId : null, taskId)
    .first<Omit<Task, "running_entry" | "links" | "checklist">>();
  if (!row) throw new HttpError(404, "Task not found");

  const running = actorId
    ? await env.DB.prepare(
        `SELECT id, task_id, user_id, started_at, ended_at, duration_seconds
           FROM time_entries WHERE task_id = ? AND user_id = ? AND ended_at IS NULL LIMIT 1`,
      )
        .bind(taskId, actorId)
        .first<Task["running_entry"]>()
    : null;

  const links = await loadTaskLinks(env, taskId, who);

  const checklist = await listItems(env, taskId);

  return { ...row, running_entry: running ?? null, links, checklist };
}
