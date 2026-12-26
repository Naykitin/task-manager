import type { Env } from "../env.ts";
import { isTaskLimitViolation, taskLimitError, taskQuota } from "../plan.ts";
import { teamActivityEnabled } from "../lib/flags.ts";
import { autoStopExpired } from "../lib/autostop.ts";
import type { Scope } from "../apikeys.ts";
import { assertBoardVisible, assertColumnVisible, assertTaskVisible } from "../db.ts";
import type { Identity } from "../auth.ts";
import type { Action } from "../permissions.ts";
import { visibleBoards } from "../permissions.ts";
import { cleanLine, HttpError, newId, requireString } from "../util.ts";
import * as boards from "../routes/boards.ts";
import * as checklist from "../routes/checklist.ts";
import * as clients from "../routes/clients.ts";
import * as pomodoro from "../routes/pomodoro.ts";
import * as tasks from "../routes/tasks.ts";
import * as timer from "../routes/timer.ts";
import * as reports from "../routes/reports.ts";
import * as timesheet from "../routes/timesheet.ts";
import { listPeople } from "../lib/assignee.ts";
import { Zone } from "../lib/zone.ts";
import * as links from "../routes/links.ts";

// ---------------------------------------------------------------------------
// MCP tools. Each tool declares the scope it needs; tools the caller's key
// does not cover are neither listed nor callable. Handlers reuse the existing
// REST route functions (and therefore their ownership checks + validation) by
// invoking them with synthetic Requests and unwrapping the JSON response.
// ---------------------------------------------------------------------------

type Args = Record<string, unknown>;

export interface ToolContext {
  env: Env;
  /** Who is calling (role, visibility); guards and route handlers take this. */
  who: Identity;
  /** The ACCOUNT id: whose boards, tasks and clients the tool works on. */
  userId: string;
  /** The person behind the credential: owns timers, Pomodoro and time entries. */
  actorId: string;
}

export interface Tool {
  name: string;
  /** Human-readable name; derived from `name` when omitted. */
  title?: string;
  description: string;
  scope: Scope;
  /** The role-level permission (permissions.ts) the tool needs on top of the key scope. */
  action?: Action;
  /** A feature switch (lib/flags.ts): while it is off the tool is not listed or callable. */
  enabled?: (env: Env) => boolean;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  handler: (args: Args, ctx: ToolContext) => Promise<unknown>;
}

/** Runs a route handler and returns its parsed JSON body. */
async function unwrap(res: Response): Promise<any> {
  const data = (await res.json()) as any;
  if (!res.ok) throw new HttpError(res.status, data?.error ?? "Request failed");
  return data;
}

function syntheticReq(method: string, body?: unknown): Request {
  return new Request("https://internal.invalid/", {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function optString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Today where the caller is, and the query parameters that say so to a report route. */
function localDay(a: Args): { today: string; params: Record<string, string> } {
  const name = optString(a.time_zone);
  const named = name ? Zone.named(name) : null;
  // An assistant can correct a wrong name; a report silently in UTC it would not notice.
  if (name && !named) throw new HttpError(400, "time_zone must be an IANA time zone, e.g. Europe/Madrid");
  const offset = typeof a.tz_offset_minutes === "number" ? a.tz_offset_minutes : 0;
  return {
    today: (named ?? Zone.fixed(offset)).date(Date.now()),
    params: name ? { tz: name } : { tzOffset: String(offset) },
  };
}

/**
 * Resolves a column by id, or by case-insensitive name within `boardId`.
 * With no `ref`, falls back to the board's first column.
 */
async function resolveColumn(
  ctx: ToolContext,
  ref: string | undefined,
  boardId: string | undefined,
): Promise<string> {
  const { env, who } = ctx;
  // Only boards the caller may see: a hidden column answers exactly like a missing one.
  const vis = visibleBoards(who, "b");
  if (ref) {
    const byId = await env.DB.prepare(
      `SELECT c.id FROM columns c JOIN boards b ON b.id = c.board_id
        WHERE c.id = ? AND ${vis.sql}`,
    )
      .bind(ref, ...vis.binds)
      .first<{ id: string }>();
    if (byId) return byId.id;
    if (boardId) {
      const byName = await env.DB.prepare(
        `SELECT c.id FROM columns c JOIN boards b ON b.id = c.board_id
          WHERE c.board_id = ? AND ${vis.sql} AND lower(c.name) IN (lower(?), lower(?))
          LIMIT 1`,
      )
        // As typed, or cleaned like the names stored since the third audit.
        .bind(boardId, ...vis.binds, ref, cleanLine(ref))
        .first<{ id: string }>();
      if (byName) return byName.id;
    }
    throw new HttpError(
      404,
      boardId
        ? `Column "${ref}" not found on that board (use get_board to see columns)`
        : `Column "${ref}" not found (pass board_id to resolve by name)`,
    );
  }
  if (!boardId) throw new HttpError(400, "Provide column or board_id");
  const first = await env.DB.prepare(
    `SELECT c.id FROM columns c JOIN boards b ON b.id = c.board_id
      WHERE c.board_id = ? AND ${vis.sql}
      ORDER BY c.position ASC LIMIT 1`,
  )
    .bind(boardId, ...vis.binds)
    .first<{ id: string }>();
  if (!first) throw new HttpError(404, "Board not found or has no columns");
  return first.id;
}

/** Moves a task by column name/id; shared by move_task and bulk_move_tasks. */
async function moveTaskByRef(a: Args, ctx: ToolContext): Promise<unknown> {
  const taskId = requireString(a.task_id, "task_id");
  await assertTaskVisible(ctx.env, ctx.who, taskId);
  const board = await ctx.env.DB.prepare(
    `SELECT c.board_id FROM tasks t JOIN columns c ON c.id = t.column_id WHERE t.id = ?`,
  )
    .bind(taskId)
    .first<{ board_id: string }>();
  const columnId = await resolveColumn(ctx, requireString(a.column, "column"), board?.board_id);
  return unwrap(
    await tasks.moveTask(
      syntheticReq("PATCH", { column_id: columnId, position: a.position }),
      taskId,
      ctx.who,
      ctx.env,
      ctx.actorId,
    ),
  );
}

/** Column id -> its board id (ownership already checked by resolveColumn). */
async function boardOfColumn(ctx: ToolContext, columnId: string): Promise<string> {
  const row = await ctx.env.DB.prepare("SELECT board_id FROM columns WHERE id = ?")
    .bind(columnId)
    .first<{ board_id: string }>();
  if (!row) throw new HttpError(404, "Column not found");
  return row.board_id;
}

const str = (description: string) => ({ type: "string", description });

/**
 * A person by "me", email or display name, within the caller's account only
 * (another account's email is "no one"). "" or "none" = nobody (unassign).
 */
async function personRef(ctx: ToolContext, ref: unknown): Promise<string | null> {
  if (ref === null || ref === "" || ref === "none") return null;
  const raw = requireString(ref, "assignee", { max: 200 }).trim();
  if (raw.toLowerCase() === "me") return ctx.actorId;
  // Viewers see no people: they get no way to test names or emails either.
  if (ctx.who.role === "viewer") throw new HttpError(403, "You do not have permission to do this");
  // Viewers are people only to the owner (as in list_people): to a member a viewer's
  // email answers exactly like an unknown one.
  const { results } = await ctx.env.DB.prepare(
    `SELECT id, email, display_name FROM users
      WHERE (id = ?1 OR account_id = ?1) AND (?2 = 1 OR account_id IS NULL OR COALESCE(role, 'viewer') <> 'viewer')`,
  )
    .bind(ctx.who.accountId, ctx.who.role === "owner" ? 1 : 0)
    .all<{ id: string; email: string; display_name: string | null }>();
  // An email always wins; a name counts only when no email matches.
  const byEmail = results.find((u) => u.email.toLowerCase() === raw.toLowerCase());
  if (byEmail) return byEmail.id;
  const fold = (s: string) => s.normalize("NFC").toLocaleLowerCase();
  const byName = results.filter((u) => u.display_name && fold(u.display_name) === fold(raw));
  if (byName.length === 0) throw new HttpError(400, `No one called "${raw}" in this account (see list_people)`);
  if (byName.length > 1) throw new HttpError(400, `More than one person is called "${raw}"; use their email`);
  return byName[0].id;
}

const ASSIGNEE = str('Assignee: "me", the email or name of someone in the account (see list_people), or "" to unassign');

export const TOOLS: Tool[] = [
  // ------------------------------- read --------------------------------
  {
    name: "list_people",
    description:
      "List the people in this account (owner, members, viewers) with their emails, to assign tasks. With board_id, says who may be assigned on that board.",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { board_id: str("Optional board id") } },
    async handler(a, { who, env }) {
      const boardId = optString(a.board_id) ?? null;
      if (boardId) await assertBoardVisible(env, who, boardId);
      return { people: await listPeople(env, who, boardId), you: who.actorId };
    },
  },
  {
    name: "list_boards",
    description:
      "List all boards (desks) with their id, name, client and task counts. Start here to discover board ids. Pass `client` (id or name, or 'none') to list only one client's boards.",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        client: str("Optional client id or name; 'none' = boards without a client"),
      },
    },
    async handler(a, { who, env }) {
      const ref = optString(a.client);
      const clientId = ref ? await clients.resolveClientRef(env, who, ref) : undefined;
      const filter =
        ref === undefined
          ? ""
          : clientId === null
            ? "AND b.client_id IS NULL"
            : "AND b.client_id = ?";
      const vis = visibleBoards(who, "b");
      const binds: unknown[] = [...vis.binds];
      if (clientId) binds.push(clientId);
      const { results } = await env.DB.prepare(
        `SELECT b.id, b.name, b.client_id, cl.name AS client_name, b.private, b.created_at,
                b.task_count -- kept by triggers (migration 0034)
           FROM boards b LEFT JOIN clients cl ON cl.id = b.client_id
          WHERE ${vis.sql} ${filter} ORDER BY b.created_at ASC`,
      )
        .bind(...binds)
        .all();
      return { boards: results };
    },
  },
  {
    name: "list_clients",
    description:
      "List clients (customers / personal projects) with id, name, hourly rate (minor units, e.g. cents), currency and board count. Boards are grouped under clients; time and money are reported per client.",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} },
    async handler(_a, { who, env }) {
      return unwrap(await clients.listClients(who, env));
    },
  },
  {
    name: "get_board",
    description:
      "Get one board with its columns and tasks. Use detail='summary' for big boards (no descriptions, link counts only) and 'column' to look at a single column.",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        board_id: str("Board id from list_boards"),
        detail: {
          type: "string",
          enum: ["full", "summary"],
          description: "full (default): descriptions, links, timers. summary: compact, cheaper for large boards.",
        },
        column: str("Optional column name or id: return only that column"),
      },
      required: ["board_id"],
    },
    async handler(a, { who, env, actorId }) {
      const data = await unwrap(
        await boards.getBoard(requireString(a.board_id, "board_id"), who, env, actorId),
      );
      const filter = optString(a.column)?.toLowerCase();
      let columns = data.board.columns as any[];
      if (filter) {
        columns = columns.filter(
          (c) => c.id === optString(a.column) || String(c.name).toLowerCase() === filter,
        );
        if (columns.length === 0) {
          throw new HttpError(404, `Column "${a.column}" not found on that board`);
        }
      }
      if (a.detail === "summary") {
        columns = columns.map((c) => ({
          id: c.id,
          name: c.name,
          position: c.position,
          task_count: c.tasks.length,
          tasks: c.tasks.map((t: any) => ({
            id: t.id,
            title: t.title,
            total_seconds: t.total_seconds,
            running: t.running_entry != null,
            link_count: t.links.length,
            checklist: {
              done: t.checklist.filter((i: any) => i.done).length,
              total: t.checklist.length,
            },
          })),
        }));
      }
      return { board: { ...data.board, columns } };
    },
  },
  {
    name: "search_tasks",
    description:
      "Search tasks by text in title or description across all boards (or one board), and/or by assignee (\"me\" lists your tasks). Returns board/column context for each match.",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        query: str("Text to look for (optional when assignee is given)"),
        assignee: str('Optional: "me", "none" (unassigned) or the email of someone in the account'),
        board_id: str("Optional: restrict to one board"),
        limit: { type: "integer", description: "Max results (default 25, max 100)" },
      },
    },
    async handler(a, ctx) {
      const { who, env } = ctx;
      const url = new URL("https://internal.invalid/api/tasks/search");
      // The REST error names its own parameter ("q"); an agent only knows "query".
      if ((a.query === undefined || a.query === "") && a.assignee === undefined) {
        throw new HttpError(400, "query or assignee is required");
      }
      if (a.query !== undefined && a.query !== "") url.searchParams.set("q", requireString(a.query, "query"));
      if (a.assignee !== undefined) {
        const id = a.assignee === "none" ? "none" : await personRef(ctx, a.assignee);
        url.searchParams.set("assignee", id ?? "none");
      }
      const board = optString(a.board_id);
      if (board) url.searchParams.set("board_id", board);
      if (typeof a.limit === "number") url.searchParams.set("limit", String(a.limit));
      return unwrap(await tasks.searchTasks(url, who, env));
    },
  },
  {
    name: "get_task",
    description:
      "Get full details of a task: description, board/column, time spent, links to other tasks, and time entries.",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: { task_id: str("Task id") },
      required: ["task_id"],
    },
    async handler(a, { who, env, actorId }) {
      const id = requireString(a.task_id, "task_id");
      await assertTaskVisible(env, who, id);
      await autoStopExpired(env, who.actorId, who.autoStopHours);
      const task = await tasks.loadTask(env, id, actorId, who);
      const where = await env.DB.prepare(
        `SELECT c.name AS column_name, b.id AS board_id, b.name AS board_name
           FROM tasks t JOIN columns c ON c.id = t.column_id
           JOIN boards b ON b.id = c.board_id WHERE t.id = ?`,
      )
        .bind(id)
        .first();
      const entries = await unwrap(await timer.listTimeEntries(id, who, env));
      return { task, ...where, time_entries: entries.entries };
    },
  },
  {
    name: "get_active_timer",
    description: "Return the currently running timer (and its task), or null if nothing is being tracked.",
    scope: "read",
    action: "time:track",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} },
    async handler(_a, { who, env }) {
      const timers = await timer.findActiveTimers(env, who);
      return { active: timers[0] ?? null, timers };
    },
  },
  {
    name: "get_team_timers",
    enabled: teamActivityEnabled,
    description:
      "Who else in the account is tracking time right now: person, task, board and client (the account owner also gets start time and elapsed seconds). Only boards you may see; empty when you work alone and for read-only (viewer) logins. Your own timer is get_active_timer.",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} },
    async handler(_a, { who, env }) {
      return { running: await timer.findTeamTimers(env, who) };
    },
  },
  {
    name: "get_pomodoro",
    description:
      "Current Pomodoro session (phase, status, remaining time, completed focus intervals) and the user's Pomodoro settings. session is null when none is active.",
    scope: "read",
    action: "time:track",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} },
    async handler(_a, { who, env }) {
      return unwrap(await pomodoro.getPomodoro(who, env));
    },
  },
  {
    name: "get_report",
    description:
      "Report over a date range: total and billable time, money earned per currency (amount_minor = cents), per client, per board and per person (when available: more than one login, and only if the account shows colleagues' activity), plus every budget (hours or money, for all time or this month) with how much is used: ratio 0.8 or more = nearly spent, 1 = used up. Use it to answer 'how much did I earn on Acme in November' or 'how much budget is left'. Defaults to the current month.",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        start: str("YYYY-MM-DD, inclusive (default: first day of this month)"),
        end: str("YYYY-MM-DD, inclusive (default: today)"),
        time_zone: str("IANA time zone for day boundaries, e.g. Europe/Madrid (follows clock changes)"),
        tz_offset_minutes: {
          type: "integer",
          description: "Instead of time_zone: minutes east of UTC, e.g. 60 for CET",
        },
        client: str("Optional client id or name; 'none' = boards without a client"),
      },
    },
    async handler(a, { who, env }) {
      const { today, params } = localDay(a);
      const url = new URL("https://internal.invalid/api/reports");
      url.searchParams.set("start", optString(a.start) ?? `${today.slice(0, 8)}01`);
      url.searchParams.set("end", optString(a.end) ?? today);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const ref = optString(a.client);
      if (ref) url.searchParams.set("client_id", (await clients.resolveClientRef(env, who, ref)) ?? "none");
      return reports.computeReport(url, who, env);
    },
  },
  {
    name: "get_timesheet",
    description:
      "Time tracked per day, task, board and client over a date range, plus money earned per currency (amount_minor = cents). Defaults to today (UTC unless time_zone or tz_offset_minutes given).",
    scope: "read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        start: str("YYYY-MM-DD, inclusive (default today)"),
        end: str("YYYY-MM-DD, inclusive (default = start or today)"),
        time_zone: str("IANA time zone for day boundaries, e.g. Europe/Madrid (follows clock changes)"),
        tz_offset_minutes: {
          type: "integer",
          description: "Instead of time_zone: minutes east of UTC, e.g. 60 for CET",
        },
        client: str(
          "Optional client id or name to report on one client only; 'none' = boards without a client",
        ),
      },
    },
    async handler(a, { who, env }) {
      const { today, params } = localDay(a);
      const start = optString(a.start) ?? today;
      const end = optString(a.end) ?? (optString(a.start) ? start : today);
      const url = new URL("https://internal.invalid/api/timesheet");
      url.searchParams.set("start", start);
      url.searchParams.set("end", end);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const ref = optString(a.client);
      if (ref) {
        url.searchParams.set(
          "client_id",
          (await clients.resolveClientRef(env, who, ref)) ?? "none",
        );
      }
      return unwrap(await timesheet.getTimesheet(url, who, env));
    },
  },

  // ------------------------------- write -------------------------------
  {
    name: "create_board",
    description:
      "Create a new board (desk) with default columns To Do / In Progress / Done. Optionally put it under a client (id or name from list_clients) so its time is tracked for that client.",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: {
        name: str("Board name"),
        client: str("Optional client id or name"),
        private: { type: "boolean", description: "Owner only: make the board visible to the owner alone (default false)" },
      },
      required: ["name"],
    },
    async handler(a, { who, env, actorId }) {
      const ref = optString(a.client);
      const clientId = ref ? await clients.resolveClientRef(env, who, ref) : null;
      const created = await unwrap(
        await boards.createBoard(
          syntheticReq("POST", { name: a.name, client_id: clientId, private: a.private }),
          who,
          env,
        ),
      );
      return unwrap(await boards.getBoard(created.board.id, who, env, actorId));
    },
  },
  {
    name: "create_client",
    description:
      "Create a client (customer or personal project). rate_minor is the hourly rate in minor units (cents), currency a 3-letter code. Then assign boards to it with create_board / update_board.",
    scope: "write",
    action: "client:manage",
    inputSchema: {
      type: "object",
      properties: {
        name: str("Client name"),
        rate_minor: { type: "integer", description: "Hourly rate in minor units, e.g. 5000 = 50.00" },
        currency: str("3-letter currency code, e.g. USD, EUR, RUB (default USD)"),
        is_personal: { type: "boolean", description: "True for your own project (not billed)" },
        color: str("Optional #rrggbb color"),
      },
      required: ["name"],
    },
    async handler(a, { who, env }) {
      const body: Record<string, unknown> = { name: a.name };
      for (const k of ["rate_minor", "currency", "is_personal", "color"]) {
        if (a[k] !== undefined) body[k] = a[k];
      }
      return unwrap(await clients.createClient(syntheticReq("POST", body), who, env));
    },
  },
  {
    name: "update_client",
    description:
      "Update a client (id or name): rename, change hourly rate/currency/color, or archive. Changing the rate affects only time tracked afterwards.",
    scope: "write",
    action: "client:manage",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        client: str("Client id or name"),
        name: str("New name"),
        rate_minor: {
          type: ["integer", "null"],
          description: "Hourly rate in minor units; null = not billed",
        },
        currency: str("3-letter currency code"),
        is_personal: { type: "boolean" },
        color: str("#rrggbb"),
        archived: { type: "boolean" },
        budget: {
          type: ["object", "null"],
          description:
            "Owner only. A spending limit: {kind:'hours', hours, period} or {kind:'money', amount_minor, period}; period 'total' (default) or 'month'. null removes it.",
        },
      },
      required: ["client"],
    },
    async handler(a, { who, env }) {
      const id = await clients.resolveClientRef(env, who, requireString(a.client, "client"));
      if (!id) throw new HttpError(400, "client is required");
      const body: Record<string, unknown> = {};
      for (const k of ["name", "rate_minor", "currency", "is_personal", "color", "archived", "budget"]) {
        if (a[k] !== undefined) body[k] = a[k];
      }
      return unwrap(await clients.updateClient(syntheticReq("PATCH", body), id, who, env));
    },
  },
  {
    name: "create_column",
    description: "Add a column to a board (appended at the end).",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: { board_id: str("Board id"), name: str("Column name") },
      required: ["board_id", "name"],
    },
    async handler(a, { env, who }) {
      return unwrap(
        await boards.createColumn(
          syntheticReq("POST", { board_id: a.board_id, name: a.name }),
          who,
          env,
        ),
      );
    },
  },
  {
    name: "create_task",
    description:
      "Create a task. Give board_id (and optionally a column name, default first column), or give column as a column id. " +
      "The description is Markdown; put actionable sub-tasks in steps (a checklist people tick off), not as '- [ ]' in the description.",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: {
        title: str("Task title"),
        description: str("Optional details"),
        board_id: str("Board id; needed when column is a name or omitted"),
        column: str("Column name (e.g. 'To Do') or column id"),
        assignee: ASSIGNEE,
        steps: {
          type: "array",
          maxItems: 50,
          items: { type: "string" },
          description: "Optional checklist steps, in order (max 50)",
        },
      },
      required: ["title"],
    },
    async handler(a, ctx) {
      if (a.steps !== undefined && (!Array.isArray(a.steps) || a.steps.length > 50)) {
        throw new HttpError(400, "steps must be an array of up to 50 strings");
      }
      // Checked before the task exists, so a bad step never leaves a task without its steps.
      if (Array.isArray(a.steps)) for (const t of a.steps) requireString(t, "step", { max: checklist.MAX_TEXT });
      const columnId = await resolveColumn(ctx, optString(a.column), optString(a.board_id));
      const created = await unwrap(
        await tasks.createTask(
          syntheticReq("POST", {
            column_id: columnId,
            title: a.title,
            description: a.description,
            ...(a.assignee !== undefined ? { assignee_id: await personRef(ctx, a.assignee) } : {}),
          }),
          ctx.who,
          ctx.env,
          ctx.actorId,
        ),
      );
      if (Array.isArray(a.steps) && a.steps.length > 0) {
        // The same path as add_checklist_items: visibility, limits and validation.
        created.task.checklist = await checklist.addItems(ctx.env, ctx.who, created.task.id, a.steps);
      }
      return created;
    },
  },
  {
    name: "bulk_create_tasks",
    description:
      "Create several tasks at once in one column (max 50). Ideal for breaking a goal into steps.",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: {
        board_id: str("Board id"),
        column: str("Column name or id (default: first column)"),
        tasks: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            properties: { title: str("Task title"), description: str("Optional details") },
            required: ["title"],
          },
        },
      },
      required: ["board_id", "tasks"],
    },
    async handler(a, ctx) {
      if (!Array.isArray(a.tasks) || a.tasks.length === 0) {
        throw new HttpError(400, "tasks must be a non-empty array");
      }
      if (a.tasks.length > 50) throw new HttpError(400, "Too many tasks (max 50)");
      const columnId = await resolveColumn(ctx, optString(a.column), optString(a.board_id));
      await assertColumnVisible(ctx.env, ctx.who, columnId);

      const posRow = await ctx.env.DB.prepare(
        "SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM tasks WHERE column_id = ?",
      )
        .bind(columnId)
        .first<{ pos: number }>();

      let basePos = posRow?.pos ?? 0;
      const now = new Date().toISOString();
      const stmts: D1PreparedStatement[] = [];
      const created: any[] = [];
      const quota = taskQuota(ctx.who, (a.tasks as Args[]).length);

      for (const t of a.tasks as Args[]) {
        const title = requireString(t.title, "title", { max: 500 , line: true });
        const description =
          typeof t.description === "string" && t.description.trim()
            ? t.description.trim()
            : null;
        const id = newId();
        const pos = basePos++;

        stmts.push(
          tasks.buildInsertTaskStmt(ctx.env, {
            id,
            columnId,
            title,
            description,
            position: pos,
            source: "manual",
            originVoiceNoteId: null,
            quota: stmts.length === 0 ? quota : undefined,
          }),
        );

        created.push({
          id,
          column_id: columnId,
          title,
          description,
          position: pos,
          source: "manual",
          origin_voice_note_id: null,
          created_at: now,
          updated_at: now,
          total_seconds: 0,
          running_entry: null,
          links: [],
          checklist: [],
        });
      }

      try {
        await ctx.env.DB.batch(stmts);
      } catch (e) {
        if (isTaskLimitViolation(e)) throw taskLimitError(ctx.who);
        throw e;
      }
      return { created: created.length, tasks: created };
    },
  },
  {
    name: "update_task",
    description:
      "Change a task's title, description (Markdown) and/or assignee. Pass an empty description to clear it, an empty assignee to unassign. Sub-tasks go in steps (add_checklist_items), not in the description. To avoid overwriting a person's edit made after you read the task, pass base_title / base_description (the values you read): if someone changed that field since, the call fails and you should get_task again.",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: {
        task_id: str("Task id"),
        title: str("New title"),
        description: str("New description"),
        assignee: ASSIGNEE,
        base_title: str("Optional: the title as you read it (detects a newer edit by someone else)"),
        base_description: str("Optional: the description as you read it (detects a newer edit by someone else)"),
      },
      required: ["task_id"],
    },
    async handler(a, ctx) {
      const { env, actorId, who } = ctx;
      const body: Args = {};
      if (a.title !== undefined) body.title = a.title;
      if (a.description !== undefined) body.description = a.description;
      const base: Args = {};
      if (a.base_title !== undefined) base.title = a.base_title;
      if (a.base_description !== undefined) base.description = a.base_description;
      if (Object.keys(base).length > 0) body.base = base;
      if (a.assignee !== undefined) body.assignee_id = await personRef(ctx, a.assignee);
      return unwrap(
        await tasks.updateTask(
          syntheticReq("PATCH", body),
          requireString(a.task_id, "task_id"),
          who,
          env,
          actorId,
        ),
      );
    },
  },
  {
    name: "move_task",
    description:
      "Move a task to another column of its board, by column name (e.g. 'Done') or id. Optional 0-based position (default: top).",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: {
        task_id: str("Task id"),
        column: str("Target column name or id"),
        position: { type: "integer", description: "0-based index in the column" },
      },
      required: ["task_id", "column"],
    },
    async handler(a, ctx) {
      return moveTaskByRef(a, ctx);
    },
  },
  {
    name: "bulk_move_tasks",
    description:
      "Move several tasks (max 50) in one call, e.g. everything finished to 'Done'. Each move succeeds or fails independently; the result lists both.",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: {
        moves: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              task_id: str("Task id"),
              column: str("Target column name or id"),
              position: { type: "integer", description: "0-based index in the column" },
            },
            required: ["task_id", "column"],
          },
        },
      },
      required: ["moves"],
    },
    async handler(a, ctx) {
      if (!Array.isArray(a.moves) || a.moves.length === 0) {
        throw new HttpError(400, "moves must be a non-empty array");
      }
      if (a.moves.length > 50) throw new HttpError(400, "Too many moves (max 50)");
      const results: unknown[] = [];
      for (const m of a.moves as Args[]) {
        try {
          await moveTaskByRef(m, ctx);
          results.push({ task_id: m.task_id, ok: true });
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          results.push({ task_id: m.task_id, ok: false, error: e.message });
        }
      }
      const failed = results.filter((r: any) => !r.ok).length;
      return { moved: results.length - failed, failed, results };
    },
  },
  {
    name: "update_board",
    title: "Update board",
    description:
      "Rename a board and/or move it to a client (`client` = id or name from list_clients; 'none' detaches it). Time tracked from now on is billed to that client.",
    scope: "write",
    action: "content:write",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        board_id: str("Board id"),
        name: str("New board name"),
        client: str("Client id or name; 'none' to detach from any client"),
        pomodoro_enabled: {
          type: "boolean",
          description: "Allow Pomodoro sessions on this board (switching off ends one running there)",
        },
        private: {
          type: "boolean",
          description: "Owner only: true = only the owner sees this board (members' timers on it stop); false = shared again",
        },
        budget: {
          type: ["object", "null"],
          description:
            "Owner only. A spending limit for this board (a money budget needs the board to have a client): {kind:'hours', hours, period} or {kind:'money', amount_minor, period}; period 'total' (default) or 'month'. null removes it.",
        },

      },
      required: ["board_id"],
    },
    async handler(a, { who, env }) {
      const patch: Record<string, unknown> = {};
      if (optString(a.name)) patch.name = a.name;
      const ref = optString(a.client);
      if (ref) patch.client_id = await clients.resolveClientRef(env, who, ref);
      if (typeof a.pomodoro_enabled === "boolean") patch.pomodoro_enabled = a.pomodoro_enabled;
      if (a.private !== undefined) patch.private = a.private;
      if (a.budget !== undefined) patch.budget = a.budget;
      return unwrap(
        await boards.updateBoard(
          syntheticReq("PATCH", patch),
          requireString(a.board_id, "board_id"),
          who,
          env,
        ),
      );
    },
  },
  {
    name: "update_column",
    title: "Rename column",
    description: "Rename a column. Reference it by id, or by name together with board_id.",
    scope: "write",
    action: "content:write",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        column: str("Current column name or id"),
        board_id: str("Board id; needed when column is a name"),
        name: str("New column name"),
      },
      required: ["column", "name"],
    },
    async handler(a, ctx) {
      const columnId = await resolveColumn(
        ctx,
        requireString(a.column, "column"),
        optString(a.board_id),
      );
      return unwrap(
        await boards.updateColumn(
          syntheticReq("PATCH", { name: a.name }),
          columnId,
          ctx.who,
          ctx.env,
        ),
      );
    },
  },
  {
    name: "move_column",
    title: "Reorder column",
    description:
      "Move a column to a new 0-based position on its board (0 = leftmost). Reference it by id, or by name together with board_id.",
    scope: "write",
    action: "content:write",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        column: str("Column name or id"),
        board_id: str("Board id; needed when column is a name"),
        position: { type: "integer", description: "New 0-based index" },
      },
      required: ["column", "position"],
    },
    async handler(a, ctx) {
      if (typeof a.position !== "number" || a.position < 0) {
        throw new HttpError(400, "position must be a non-negative integer");
      }
      const columnId = await resolveColumn(
        ctx,
        requireString(a.column, "column"),
        optString(a.board_id),
      );
      const boardId = await boardOfColumn(ctx, columnId);
      const { results } = await ctx.env.DB.prepare(
        "SELECT id FROM columns WHERE board_id = ? ORDER BY position ASC, name ASC",
      )
        .bind(boardId)
        .all<{ id: string }>();
      const ids = results.map((r) => r.id).filter((id) => id !== columnId);
      ids.splice(Math.min(Math.floor(a.position), ids.length), 0, columnId);
      return unwrap(
        await boards.reorderColumns(
          syntheticReq("PUT", { column_ids: ids }),
          boardId,
          ctx.who,
          ctx.env,
        ),
      );
    },
  },
  {
    name: "unlink_tasks",
    description:
      "Remove a relation between two tasks. 'blocks' is directional (from blocks to); 'related' and 'duplicate' match either order. Omit relation_type to remove every relation between the pair.",
    scope: "write",
    action: "content:write",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        from_task_id: str("Source task id"),
        to_task_id: str("Target task id"),
        relation_type: { type: "string", enum: ["blocks", "related", "duplicate"] },
      },
      required: ["from_task_id", "to_task_id"],
    },
    async handler(a, { who, env }) {
      const from = requireString(a.from_task_id, "from_task_id");
      const to = requireString(a.to_task_id, "to_task_id");
      const removed = await links.removeLink(env, who, from, to, optString(a.relation_type));
      return { ok: true, removed };
    },
  },
  {
    name: "add_time_entry",
    description:
      "Log a completed time entry on a task after the fact (e.g. 'I worked on this yesterday 14:00-15:30'). Times are ISO 8601 UTC.",
    scope: "write",
    action: "time:track",
    inputSchema: {
      type: "object",
      properties: {
        task_id: str("Task id"),
        started_at: str("ISO 8601 start, e.g. 2026-11-19T14:00:00Z"),
        ended_at: str("ISO 8601 end, must be after start"),
      },
      required: ["task_id", "started_at", "ended_at"],
    },
    async handler(a, { who, env }) {
      return unwrap(
        await timer.createManualEntry(
          syntheticReq("POST", { started_at: a.started_at, ended_at: a.ended_at }),
          requireString(a.task_id, "task_id"),
          who,
          env,
        ),
      );
    },
  },
  {
    name: "update_time_entry",
    description:
      "Correct the start and/or end of a time entry (get entry ids from get_task). Useful after forgetting to stop a timer.",
    scope: "write",
    action: "time:track",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        entry_id: str("Time entry id"),
        started_at: str("New ISO 8601 start"),
        ended_at: str("New ISO 8601 end"),
      },
      required: ["entry_id"],
    },
    async handler(a, { who, env }) {
      const body: Args = {};
      if (a.started_at !== undefined) body.started_at = a.started_at;
      if (a.ended_at !== undefined) body.ended_at = a.ended_at;
      return unwrap(
        await timer.updateTimeEntry(
          syntheticReq("PATCH", body),
          requireString(a.entry_id, "entry_id"),
          who,
          env,
        ),
      );
    },
  },
  {
    name: "add_checklist_items",
    description:
      "Add steps (a checklist) to a task, appended in order (max 50 per call, 100 per task). Great for breaking a task into stages.",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: {
        task_id: str("Task id"),
        items: { type: "array", maxItems: 50, items: { type: "string" }, description: "Step texts" },
      },
      required: ["task_id", "items"],
    },
    async handler(a, { env, who }) {
      if (!Array.isArray(a.items) || a.items.length > 50) {
        throw new HttpError(400, "items must be an array of 1-50 strings");
      }
      const items = await checklist.addItems(
        env,
        who,
        requireString(a.task_id, "task_id"),
        a.items,
      );
      return { items };
    },
  },
  {
    name: "update_checklist_item",
    title: "Update checklist step",
    description:
      "Tick or untick a step (done) and/or change its text. Get step ids from get_task.",
    scope: "write",
    action: "content:write",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        item_id: str("Checklist item id"),
        done: { type: "boolean", description: "true = completed" },
        text: str("New step text"),
      },
      required: ["item_id"],
    },
    async handler(a, { env, who }) {
      const body: Args = {};
      if (a.done !== undefined) body.done = a.done;
      if (a.text !== undefined) body.text = a.text;
      return unwrap(
        await checklist.updateItem(
          syntheticReq("PATCH", body),
          requireString(a.item_id, "item_id"),
          who,
          env,
        ),
      );
    },
  },
  {
    name: "link_tasks",
    description:
      "Create a relation between two tasks: 'blocks' (from blocks to), 'related', or 'duplicate'.",
    scope: "write",
    action: "content:write",
    inputSchema: {
      type: "object",
      properties: {
        from_task_id: str("Source task id"),
        to_task_id: str("Target task id"),
        relation_type: { type: "string", enum: ["blocks", "related", "duplicate"] },
      },
      required: ["from_task_id", "to_task_id", "relation_type"],
    },
    async handler(a, { who, env }) {
      const from = requireString(a.from_task_id, "from_task_id");
      const to = requireString(a.to_task_id, "to_task_id");
      const rel = await links.createLink(env, who, from, to, a.relation_type);
      return { ok: true, from_task_id: from, to_task_id: to, relation_type: rel };
    },
  },
  {
    name: "start_pomodoro",
    description:
      "Start a Pomodoro session: a focus interval on the task (tracked as normal time), then breaks. Only works on boards where Pomodoro is enabled (update_board pomodoro_enabled). Replaces any running timer.",
    scope: "write",
    action: "time:track",
    inputSchema: {
      type: "object",
      properties: { task_id: str("Task id") },
      required: ["task_id"],
    },
    async handler(a, { who, env }) {
      return unwrap(
        await pomodoro.pomodoroAction(
          syntheticReq("POST", { task_id: requireString(a.task_id, "task_id") }),
          "start",
          who,
          env,
        ),
      );
    },
  },
  {
    name: "pomodoro_action",
    description:
      "Control the active Pomodoro session: next (start the queued phase), pause, resume, skip (end the current phase early) or stop (end the session).",
    scope: "write",
    action: "time:track",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["next", "pause", "resume", "skip", "stop"] } },
      required: ["action"],
    },
    async handler(a, { who, env }) {
      const action = requireString(a.action, "action");
      if (!["next", "pause", "resume", "skip", "stop"].includes(action)) {
        throw new HttpError(400, "action must be next, pause, resume, skip or stop");
      }
      return unwrap(await pomodoro.pomodoroAction(syntheticReq("POST", {}), action, who, env));
    },
  },
  {
    name: "start_timer",
    description: "Start time tracking on a task. Any other running timer is stopped automatically.",
    scope: "write",
    action: "time:track",
    inputSchema: {
      type: "object",
      properties: { task_id: str("Task id") },
      required: ["task_id"],
    },
    async handler(a, { who, env }) {
      return unwrap(
        await timer.startTimer(requireString(a.task_id, "task_id"), who, env),
      );
    },
  },
  {
    name: "stop_timer",
    description: "Stop the running timer on a task and record its duration.",
    scope: "write",
    action: "time:track",
    inputSchema: {
      type: "object",
      properties: { task_id: str("Task id of the running timer") },
      required: ["task_id"],
    },
    async handler(a, { who, env }) {
      return unwrap(
        await timer.stopTimer(requireString(a.task_id, "task_id"), who, env),
      );
    },
  },

  // ------------------------------- delete ------------------------------
  {
    name: "delete_time_entry",
    description: "Permanently delete one time entry. Irreversible.",
    scope: "delete",
    action: "time:track",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: { entry_id: str("Time entry id") },
      required: ["entry_id"],
    },
    async handler(a, { who, env }) {
      return unwrap(
        await timer.deleteTimeEntry(
          requireString(a.entry_id, "entry_id"),
          who,
          env,
        ),
      );
    },
  },
  {
    name: "delete_checklist_item",
    description: "Permanently delete one checklist step. Irreversible.",
    scope: "delete",
    action: "content:delete",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: { item_id: str("Checklist item id") },
      required: ["item_id"],
    },
    async handler(a, { who, env }) {
      return unwrap(
        await checklist.deleteItem(requireString(a.item_id, "item_id"), who, env),
      );
    },
  },
  {
    name: "delete_task",
    description: "Permanently delete a task and its time entries. Irreversible.",
    scope: "delete",
    action: "content:delete",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: { task_id: str("Task id") },
      required: ["task_id"],
    },
    async handler(a, { who, env }) {
      return unwrap(await tasks.deleteTask(requireString(a.task_id, "task_id"), who, env));
    },
  },
  {
    name: "delete_column",
    description: "Permanently delete a column with all its tasks. Irreversible.",
    scope: "delete",
    action: "content:delete",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: { column_id: str("Column id") },
      required: ["column_id"],
    },
    async handler(a, { who, env }) {
      return unwrap(
        await boards.deleteColumn(requireString(a.column_id, "column_id"), who, env),
      );
    },
  },
  {
    name: "delete_board",
    description: "Permanently delete a board with all columns, tasks and time entries. Irreversible.",
    scope: "delete",
    action: "board:delete",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: { board_id: str("Board id") },
      required: ["board_id"],
    },
    async handler(a, { who, env }) {
      return unwrap(await boards.deleteBoard(requireString(a.board_id, "board_id"), who, env));
    },
  },
];
