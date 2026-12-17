import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import type {
  Board,
  BoardDetail,
  ChecklistItem,
  Column,
  ColumnWithTasks,
  RelationType,
  Task,
  TaskLinkView,
  TimeEntry,
} from "../../shared/types.ts";
import { assertBoardVisible, assertClientVisible, assertColumnVisible } from "../db.ts";
import { autoStopExpired } from "../lib/autostop.ts";
import { endSessionOnBoard } from "./pomodoro.ts";
import { can, isNarrowed, ownHoursOnly, requireCan, visibleBoards } from "../permissions.ts";
import { assigneeColumn } from "../lib/assignee.ts";
import { FREE_BOARD_LIMIT, hasFeature, requireBoardSlot, requirePlan } from "../plan.ts";
import { stopTimersOutsideScope } from "../lib/scope.ts";
import { type BudgetColumns, parseBudget, resetBudgetAlerts, withBudget } from "../lib/budget.ts";
import { cleanLine, HttpError, json, newId, readJson, requireString } from "../util.ts";
import { baseOf, casUpdate, conflictBody, normBudget, type FieldWrite } from "../lib/editConflict.ts";

/**
 * `private` on create or update: true or false. Only the account owner may set
 * it (403 otherwise), and a board nobody but the owner can see is never in a
 * member's view, so this never needs the client rules.
 */
function parsePrivate(v: unknown, who: Identity): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new HttpError(400, "private must be true or false");
  requireCan(who, "board:private");
  return v;
}

/** A board row as selected here: the budget still in its three columns. */
type BoardRow = Omit<Board, "budget"> & BudgetColumns;

export async function listBoards(who: Identity, env: Env): Promise<Response> {
  const f = visibleBoards(who, "b");
  const { results } = await env.DB.prepare(
    `SELECT b.id, b.user_id, b.name, b.client_id, b.pomodoro_enabled, b.private, b.budget_kind, b.budget_amount, b.budget_period, b.created_at
       FROM boards b WHERE ${f.sql} ORDER BY b.created_at ASC`,
  )
    .bind(...f.binds)
    .all<BoardRow>();
  return json({ boards: results.map((r) => withBudget(r, who)) });
}

export async function createBoard(
  req: Request,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:write");
  const body = await readJson<{ name?: string; client_id?: string | null; private?: unknown }>(req);
  const name = requireString(body.name, "name", { max: 100 , line: true });
  const isPrivate = parsePrivate(body.private, who);
  const clientId = typeof body.client_id === "string" && body.client_id ? body.client_id : null;
  if (clientId) await assertClientVisible(env, who, clientId);
  // A narrowed member only sees boards of their clients: a board without one
  // would vanish from their own view the moment it is created.
  if (isNarrowed(who) && !clientId) {
    throw new HttpError(400, "Choose one of your clients for the new board");
  }
  await requireBoardSlot(env, who);
  const id = newId();
  if (hasFeature(who, "boards")) {
    await env.DB.prepare("INSERT INTO boards (id, user_id, name, client_id, private) VALUES (?, ?, ?, ?, ?)")
      .bind(id, who.accountId, name, clientId, isPrivate ? 1 : 0)
      .run();
  } else {
    // Free: the count and the insert in one statement, so parallel requests
    // cannot slip past the limit between requireBoardSlot and here.
    const res = await env.DB.prepare(
      `INSERT INTO boards (id, user_id, name, client_id, private)
       SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM boards WHERE user_id = ?) < ?`,
    )
      .bind(id, who.accountId, name, clientId, isPrivate ? 1 : 0, who.accountId, FREE_BOARD_LIMIT)
      .run();
    if (!res.meta.changes) requirePlan(who, "boards");
  }
  // Seed the usual three columns.
  const stmts = ["To Do", "In Progress", "Done"].map((n, i) =>
    env.DB.prepare(
      "INSERT INTO columns (id, board_id, name, position) VALUES (?, ?, ?, ?)",
    ).bind(newId(), id, n, i),
  );
  await env.DB.batch(stmts);
  const board = await env.DB.prepare(
    "SELECT id, user_id, name, client_id, pomodoro_enabled, private, budget_kind, budget_amount, budget_period, created_at FROM boards WHERE id = ?",
  )
    .bind(id)
    .first<BoardRow>();
  return json({ board: board && withBudget(board, who) }, { status: 201 });
}

/** PATCH /api/boards/:id — rename and/or assign to a client (client_id null detaches). */
export async function updateBoard(
  req: Request,
  boardId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:write");
  await assertBoardVisible(env, who, boardId);
  const body = await readJson<{
    name?: string;
    client_id?: string | null;
    pomodoro_enabled?: boolean;
    private?: unknown;
    budget?: unknown;
    base?: unknown;
    force?: boolean;
  }>(req);
  const isPrivate = parsePrivate(body.private, who);
  // Name and budget are edited in a dialog that starts from the current value: `base`
  // catches a colleague's change made meanwhile (lib/editConflict.ts). Client, Pomodoro
  // and private are one-click actions: the last click wins.
  const base = baseOf(body);
  const baseFor = (field: string, parse: (v: unknown) => readonly unknown[]) => {
    if (!base || !(field in base)) return undefined;
    try {
      return parse(base[field]);
    } catch {
      return undefined;
    }
  };
  const writes: FieldWrite[] = [];
  if (body.name !== undefined) {
    writes.push({
      field: "name",
      cols: ["name"],
      values: [requireString(body.name, "name", { max: 100 , line: true })],
      base: baseFor("name", (v) => [requireString(v, "name")]),
    });
  }
  if (body.client_id !== undefined) {
    if (body.client_id !== null && typeof body.client_id !== "string") {
      throw new HttpError(400, "client_id must be a string or null");
    }
    if (body.client_id) await assertClientVisible(env, who, body.client_id);
    // Same reason as in createBoard: detaching would hide the board from them.
    if (isNarrowed(who) && !body.client_id) {
      throw new HttpError(400, "A board must keep one of your clients");
    }
    // The board's client decides whom its hours are billed to and which of that client's
    // viewers (often the customer) read it: only the owner moves a board to another client.
    if (!can(who, "client:manage")) {
      const row = await env.DB.prepare("SELECT client_id FROM boards WHERE id = ?")
        .bind(boardId)
        .first<{ client_id: string | null }>();
      if (row && (row.client_id ?? null) !== (body.client_id || null)) {
        throw new HttpError(403, "Only the account owner can change a board's client");
      }
      // Unchanged: nothing to write (a write here could undo the owner's change made
      // at the same moment).
    } else {
      writes.push({ field: "client_id", cols: ["client_id"], values: [body.client_id || null] });
    }
  }
  if (body.pomodoro_enabled !== undefined) {
    if (typeof body.pomodoro_enabled !== "boolean") {
      throw new HttpError(400, "pomodoro_enabled must be true or false");
    }
    writes.push({ field: "pomodoro_enabled", cols: ["pomodoro_enabled"], values: [body.pomodoro_enabled ? 1 : 0] });
  }
  if (isPrivate !== undefined) {
    writes.push({ field: "private", cols: ["private"], values: [isPrivate ? 1 : 0] });
  }
  if (body.budget !== undefined) {
    requireCan(who, "budget:manage");
    // Clearing a budget stays possible on Free; setting one needs the plan.
    if (body.budget !== null) requirePlan(who, "budgets");
    const [kind, amount, period] = parseBudget(body.budget);
    if (kind === "money") {
      // A money budget is counted in the client's currency: the board needs a client.
      const clientAfter =
        body.client_id !== undefined
          ? body.client_id || null
          : ((await env.DB.prepare("SELECT client_id FROM boards WHERE id = ?").bind(boardId).first<{ client_id: string | null }>())?.client_id ?? null);
      if (!clientAfter) throw new HttpError(400, "A money budget needs the board to belong to a client");
    }
    writes.push({
      field: "budget",
      cols: ["budget_kind", "budget_amount", "budget_period"],
      values: [kind, amount, period],
      base: baseFor("budget", parseBudget),
      alsoSet: resetBudgetAlerts([kind, amount, period]),
    });
  }
  if (writes.length === 0) {
    // A member re-sending the board's current client: nothing changes.
    if (body.client_id !== undefined) return json({ board: withBudget(await readVisibleBoard(env, who, boardId), who) });
    throw new HttpError(400, "Nothing to update");
  }
  const r = await casUpdate(env, {
    table: "boards",
    id: boardId,
    writes,
    force: body.force === true,
    // Names compared cleaned (base, stored and new), so a name stored before names were
    // cleaned does not count as changed.
    normalize: (field, v) =>
      field === "budget" ? normBudget(v) : field === "name" ? [typeof v[0] === "string" ? cleanLine(v[0]) : v[0]] : v,
  });
  if (!r.ok) {
    // Re-read through visibleBoards: the change that caused the conflict may have hidden it.
    const current = await readVisibleBoard(env, who, boardId);
    return json(conflictBody(r.conflicts, { board: withBudget(current, who) }), { status: 409 });
  }
  // Switching Pomodoro off ends a session running on this board.
  if (body.pomodoro_enabled === false) await endSessionOnBoard(env, boardId);
  // A new client can hide the board from members who were working on it.
  // (also when the board turned private: members' timers on it end)
  if (body.client_id !== undefined || isPrivate === true) await stopTimersOutsideScope(env, who.accountId);
  return json({ board: withBudget(await readVisibleBoard(env, who, boardId), who) });
}

/** A board after a write, only if the caller still sees it (deleted or hidden: 404). */
async function readVisibleBoard(env: Env, who: Identity, boardId: string): Promise<BoardRow> {
  const f = visibleBoards(who, "b");
  const row = await env.DB.prepare(
    `SELECT b.id, b.user_id, b.name, b.client_id, b.pomodoro_enabled, b.private, b.budget_kind, b.budget_amount, b.budget_period, b.created_at
       FROM boards b WHERE b.id = ? AND ${f.sql}`,
  )
    .bind(boardId, ...f.binds)
    .first<BoardRow>();
  if (!row) throw new HttpError(404, "Board not found");
  return row;
}

/** DELETE /api/boards/:id — removes the board and everything under it. */
export async function deleteBoard(
  boardId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "board:delete");
  await assertBoardVisible(env, who, boardId);
  // Explicit cascade: D1 does not reliably enforce ON DELETE CASCADE, so we
  // remove time entries, tasks, and columns for this board ourselves.
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM task_links WHERE from_task_id IN (
         SELECT t.id FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = ?
       ) OR to_task_id IN (
         SELECT t.id FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = ?
       )`,
    ).bind(boardId, boardId),
    env.DB.prepare(
      `DELETE FROM time_entries WHERE task_id IN (
         SELECT t.id FROM tasks t
           JOIN columns c ON c.id = t.column_id
          WHERE c.board_id = ?)`,
    ).bind(boardId),
    env.DB.prepare(
      `DELETE FROM task_checklist_items WHERE task_id IN (
         SELECT t.id FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = ?)`,
    ).bind(boardId),
    env.DB.prepare(
      `DELETE FROM pomodoro_done WHERE task_id IN (
         SELECT t.id FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = ?)`,
    ).bind(boardId),
    env.DB.prepare(
      `DELETE FROM pomodoro_sessions WHERE task_id IN (
         SELECT t.id FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = ?)`,
    ).bind(boardId),
    env.DB.prepare(
      "DELETE FROM tasks WHERE column_id IN (SELECT id FROM columns WHERE board_id = ?)",
    ).bind(boardId),
    env.DB.prepare("DELETE FROM columns WHERE board_id = ?").bind(boardId),
    env.DB.prepare("DELETE FROM boards WHERE id = ? AND user_id = ?").bind(
      boardId,
      who.accountId,
    ),
  ]);
  return json({ ok: true });
}

/**
 * GET /api/boards/:id — board with columns and nested tasks + time totals.
 * `who` decides which boards are visible; `actorId` is the caller, whose
 * own running timer is attached. Task totals include every member's time.
 */
export async function getBoard(
  boardId: string,
  who: Identity,
  env: Env,
  actorId: string,
): Promise<Response> {
  await autoStopExpired(env, actorId, actorId === who.actorId ? who.autoStopHours : undefined);
  const f = visibleBoards(who, "b");
  const board = await env.DB.prepare(
    `SELECT b.id, b.user_id, b.name, b.client_id, b.pomodoro_enabled, b.private, b.budget_kind, b.budget_amount, b.budget_period, b.created_at
       FROM boards b WHERE b.id = ? AND ${f.sql}`,
  )
    .bind(boardId, ...f.binds)
    .first<BoardRow>();
  if (!board) throw new HttpError(404, "Board not found");

  const columns = await env.DB.prepare(
    "SELECT id, board_id, name, position FROM columns WHERE board_id = ? ORDER BY position ASC, name ASC",
  )
    .bind(boardId)
    .all<Column>();

  // Tasks for the whole board with their totals. Everyone's totals are stored on the task
  // (triggers, migrations/0029_task_totals.sql): summing them here read every time entry
  // of the board. ownHoursOnly: a member's own time and Pomodoros (fixed focus length =
  // hours), summed live.
  const own = ownHoursOnly(who);
  const tasks = await env.DB.prepare(
    own
      ? `SELECT t.id, t.column_id, t.title, t.description, t.position,
                t.created_at, t.updated_at, t.source, t.origin_voice_note_id, ${assigneeColumn(who)},
                COALESCE(SUM(te.duration_seconds), 0) AS total_seconds,
                (SELECT COUNT(*) FROM pomodoro_done pd WHERE pd.task_id = t.id AND pd.user_id = ?1) AS pomodoro_count
           FROM tasks t
           JOIN columns c ON c.id = t.column_id
           LEFT JOIN time_entries te ON te.task_id = t.id AND te.ended_at IS NOT NULL AND te.user_id = ?1
          WHERE c.board_id = ?2
          GROUP BY t.id
          ORDER BY t.position ASC, t.created_at ASC, t.id ASC`
      : `SELECT t.id, t.column_id, t.title, t.description, t.position,
                t.created_at, t.updated_at, t.source, t.origin_voice_note_id, ${assigneeColumn(who)},
                t.tracked_seconds AS total_seconds, t.pomodoro_total AS pomodoro_count
           FROM tasks t
           JOIN columns c ON c.id = t.column_id
          WHERE c.board_id = ?2
          ORDER BY t.position ASC, t.created_at ASC, t.id ASC`,
  )
    .bind(own ? who.actorId : null, boardId)
    .all<Omit<Task, "running_entry">>();

  // The caller's running timers (one in single-timer mode, possibly several in parallel mode).
  const { results: runningRows } = await env.DB.prepare(
    `SELECT id, task_id, user_id, started_at, ended_at, duration_seconds
       FROM time_entries
      WHERE user_id = ? AND ended_at IS NULL`,
  )
    .bind(actorId)
    .all<TimeEntry>();
  const runningByTask = new Map<string, TimeEntry>();
  for (const r of runningRows) {
    if (!runningByTask.has(r.task_id)) runningByTask.set(r.task_id, r);
  }

  // Every link between two tasks on this board, one row per link — expanded
  // into two per-task view entries (one for each side) below.
  const linkRows = await env.DB.prepare(
    `SELECT tl.from_task_id, tl.to_task_id, tl.relation_type,
            tf.title AS from_title, tt.title AS to_title
       FROM task_links tl
       JOIN tasks tf ON tf.id = tl.from_task_id
       JOIN columns cf ON cf.id = tf.column_id
       JOIN tasks tt ON tt.id = tl.to_task_id
       JOIN columns ct ON ct.id = tt.column_id
      WHERE cf.board_id = ? AND ct.board_id = ?`,
  )
    .bind(boardId, boardId)
    .all<{
      from_task_id: string;
      to_task_id: string;
      relation_type: RelationType;
      from_title: string;
      to_title: string;
    }>();

  const linksByTask = new Map<string, TaskLinkView[]>();
  for (const l of linkRows.results) {
    const outgoing = linksByTask.get(l.from_task_id) ?? [];
    outgoing.push({
      task_id: l.to_task_id,
      title: l.to_title,
      relation_type: l.relation_type,
      direction: "outgoing",
    });
    linksByTask.set(l.from_task_id, outgoing);

    const incoming = linksByTask.get(l.to_task_id) ?? [];
    incoming.push({
      task_id: l.from_task_id,
      title: l.from_title,
      relation_type: l.relation_type,
      direction: "incoming",
    });
    linksByTask.set(l.to_task_id, incoming);
  }

  const itemRows = await env.DB.prepare(
    `SELECT i.id, i.task_id, i.text, i.done, i.position
       FROM task_checklist_items i
       JOIN tasks t ON t.id = i.task_id
       JOIN columns c ON c.id = t.column_id
      WHERE c.board_id = ?
      ORDER BY i.position ASC, i.created_at ASC`,
  )
    .bind(boardId)
    .all<{ id: string; task_id: string; text: string; done: number; position: number }>();
  const checklistByTask = new Map<string, ChecklistItem[]>();
  for (const r of itemRows.results) {
    const arr = checklistByTask.get(r.task_id) ?? [];
    arr.push({ ...r, done: r.done === 1 });
    checklistByTask.set(r.task_id, arr);
  }

  const byColumn = new Map<string, Task[]>();
  for (const t of tasks.results) {
    const task: Task = {
      ...t,
      running_entry: runningByTask.get(t.id) ?? null,
      links: linksByTask.get(t.id) ?? [],
      checklist: checklistByTask.get(t.id) ?? [],
    };
    const arr = byColumn.get(t.column_id) ?? [];
    arr.push(task);
    byColumn.set(t.column_id, arr);
  }

  const columnsWithTasks: ColumnWithTasks[] = columns.results.map((c) => ({
    ...c,
    tasks: byColumn.get(c.id) ?? [],
  }));

  const detail: BoardDetail = { ...withBudget(board, who), columns: columnsWithTasks };
  return json({ board: detail });
}

export async function createColumn(
  req: Request,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:write");
  const body = await readJson<{ board_id?: string; name?: string }>(req);
  const boardId = requireString(body.board_id, "board_id");
  const name = requireString(body.name, "name", { max: 100 , line: true });
  await assertBoardVisible(env, who, boardId);

  const posRow = await env.DB.prepare(
    "SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM columns WHERE board_id = ?",
  )
    .bind(boardId)
    .first<{ pos: number }>();

  const id = newId();
  await env.DB.prepare(
    "INSERT INTO columns (id, board_id, name, position) VALUES (?, ?, ?, ?)",
  )
    .bind(id, boardId, name, posRow?.pos ?? 0)
    .run();
  const column = await env.DB.prepare(
    "SELECT id, board_id, name, position FROM columns WHERE id = ?",
  )
    .bind(id)
    .first<Column>();
  return json({ column }, { status: 201 });
}

export async function updateColumn(
  req: Request,
  columnId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:write");
  await assertColumnVisible(env, who, columnId);
  const body = await readJson<{ name?: string; position?: number }>(req);

  const sets: string[] = [];
  const binds: unknown[] = [];
  if (body.name !== undefined) {
    sets.push("name = ?");
    binds.push(requireString(body.name, "name", { max: 100 , line: true }));
  }
  if (body.position !== undefined) {
    if (typeof body.position !== "number") {
      throw new HttpError(400, "position must be a number");
    }
    sets.push("position = ?");
    binds.push(body.position);
  }
  if (sets.length === 0) throw new HttpError(400, "Nothing to update");

  binds.push(columnId);
  await env.DB.prepare(`UPDATE columns SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...binds)
    .run();
  const column = await env.DB.prepare(
    "SELECT id, board_id, name, position FROM columns WHERE id = ?",
  )
    .bind(columnId)
    .first<Column>();
  return json({ column });
}

/**
 * PUT /api/boards/:id/columns/order - { column_ids: string[] } in the desired
 * left-to-right order. Every id must belong to the board; columns not listed
 * (e.g. created in another tab meanwhile) keep their relative order after the
 * listed ones. Positions are rewritten atomically as 0..n-1.
 */
export async function reorderColumns(
  req: Request,
  boardId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:write");
  await assertBoardVisible(env, who, boardId);
  const body = await readJson<{ column_ids?: unknown }>(req);
  if (
    !Array.isArray(body.column_ids) ||
    body.column_ids.length === 0 ||
    body.column_ids.length > 200 ||
    body.column_ids.some((x) => typeof x !== "string")
  ) {
    throw new HttpError(400, "column_ids must be a non-empty array of ids");
  }
  const requested = [...new Set(body.column_ids as string[])];

  const existing = await env.DB.prepare(
    "SELECT id FROM columns WHERE board_id = ? ORDER BY position ASC, name ASC",
  )
    .bind(boardId)
    .all<{ id: string }>();
  const known = new Set(existing.results.map((r) => r.id));
  if (requested.some((id) => !known.has(id))) {
    throw new HttpError(400, "column_ids contains a column that is not on this board");
  }
  const listed = new Set(requested);
  const order = [
    ...requested,
    ...existing.results.map((r) => r.id).filter((id) => !listed.has(id)),
  ];

  await env.DB.batch(
    order.map((id, i) =>
      env.DB.prepare("UPDATE columns SET position = ? WHERE id = ? AND board_id = ?").bind(
        i,
        id,
        boardId,
      ),
    ),
  );
  const columns = await env.DB.prepare(
    "SELECT id, board_id, name, position FROM columns WHERE board_id = ? ORDER BY position ASC",
  )
    .bind(boardId)
    .all<Column>();
  return json({ columns: columns.results });
}

export async function deleteColumn(
  columnId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:delete");
  await assertColumnVisible(env, who, columnId);
  // Same rule as deleteTask: a member cannot wipe other people's hours with a column.
  // While colleagues' activity is hidden, the refusal does not say why.
  if (!can(who, "time:edit_any")) {
    const others = await env.DB.prepare(
      "SELECT 1 FROM time_entries WHERE task_id IN (SELECT id FROM tasks WHERE column_id = ?) AND user_id <> ? LIMIT 1",
    )
      .bind(columnId, who.actorId)
      .first();
    if (others) {
      throw new HttpError(
        403,
        ownHoursOnly(who) ? "Only the account owner can delete this column" : "Other people tracked time in this column: only the account owner can delete it",
      );
    }
  }
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM task_links WHERE from_task_id IN (SELECT id FROM tasks WHERE column_id = ?)
         OR to_task_id IN (SELECT id FROM tasks WHERE column_id = ?)`,
    ).bind(columnId, columnId),
    env.DB.prepare(
      "DELETE FROM time_entries WHERE task_id IN (SELECT id FROM tasks WHERE column_id = ?)",
    ).bind(columnId),
    env.DB.prepare(
      "DELETE FROM task_checklist_items WHERE task_id IN (SELECT id FROM tasks WHERE column_id = ?)",
    ).bind(columnId),
    env.DB.prepare(
      "DELETE FROM pomodoro_done WHERE task_id IN (SELECT id FROM tasks WHERE column_id = ?)",
    ).bind(columnId),
    env.DB.prepare(
      "DELETE FROM pomodoro_sessions WHERE task_id IN (SELECT id FROM tasks WHERE column_id = ?)",
    ).bind(columnId),
    env.DB.prepare("DELETE FROM tasks WHERE column_id = ?").bind(columnId),
    env.DB.prepare("DELETE FROM columns WHERE id = ?").bind(columnId),
  ]);
  return json({ ok: true });
}
