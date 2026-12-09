import type { Env } from "../env.ts";
import { buildInsertTaskStmt } from "./tasks.ts";
import type { Identity } from "../auth.ts";
import { isNarrowed, ownHoursOnly, requireCan, visibleBoards } from "../permissions.ts";
import { FREE_BOARD_LIMIT, hasFeature, isTaskLimitViolation, requireTaskSlots, taskLimitError } from "../plan.ts";
import { cleanLine, HttpError, json, newId, readJson } from "../util.ts";
import { csvCell, fromCsvCell } from "../lib/csv.ts";
import { entryProblem, MAX_ENTRY_SECONDS } from "../lib/timeBounds.ts";

// ---------------------------------------------------------------------------
// Time-entry backup: full CSV export and a safe, idempotent CSV import.
//
// Two formats are understood on import (detected from the header row):
//   full      entry_id,board,column,task,started_at,ended_at,duration_seconds
//             (written by GET /api/time-entries/export; restores exactly)
//   timesheet date,board,task,duration_hms,duration_hours,duration_seconds
//             (the per-day "Export CSV" of the Timesheet; one approximate
//              entry per row, placed at 09:00 local time of that day)
// Boards/tasks are matched by name (case-insensitive) and created if missing.
// Entries that already exist (same task + start + end) are skipped, so running
// the same import twice is harmless.
// ---------------------------------------------------------------------------

const MAX_CSV_BYTES = 2_000_000;
// One import is one request against the write limit, so it is bounded on its own: rows,
// new tasks (each a row too), and imports per minute (worker/index.ts).
const MAX_ROWS = 5_000;
const MAX_NEW_TASKS = 500;
const CHUNK = 50;

/**
 * GET /api/time-entries/export - every completed entry on the boards the
 * caller can see (the whole account for owners and members; only their own
 * entries when colleagues' activity is hidden from them). Hours only: the
 * file has no money columns, so there is nothing to redact.
 */
export async function exportTimeEntriesCsv(
  who: Identity,
  env: Env,
): Promise<Response> {
  const vis = visibleBoards(who, "b");
  const { results } = await env.DB.prepare(
    `SELECT te.id, b.name AS board, c.name AS col, t.title AS task,
            te.started_at, te.ended_at, te.duration_seconds
       FROM time_entries te
       JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE ${vis.sql} AND te.ended_at IS NOT NULL AND (? = 1 OR te.user_id = ?)
      ORDER BY te.started_at ASC`,
  )
    .bind(...vis.binds, who.seesActivity ? 1 : 0, who.actorId)
    .all<{
      id: string;
      board: string;
      col: string;
      task: string;
      started_at: string;
      ended_at: string;
      duration_seconds: number;
    }>();

  const lines = ["entry_id,board,column,task,started_at,ended_at,duration_seconds"];
  for (const r of results) {
    lines.push(
      [
        r.id,
        csvCell(r.board),
        csvCell(r.col),
        csvCell(r.task),
        r.started_at,
        r.ended_at,
        String(r.duration_seconds ?? 0),
      ].join(","),
    );
  }
  const day = new Date().toISOString().slice(0, 10);
  return new Response(lines.join("\n") + "\n", {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="time-entries-backup_${day}.csv"`,
    },
  });
}

/** Minimal RFC 4180 parser: quotes, escaped quotes, CRLF/LF, embedded newlines. */
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

interface ParsedEntry {
  line: number;
  board: string;
  column: string | null;
  task: string;
  startedAt: string;
  endedAt: string;
  entryId: string | null;
}

interface Problem {
  line: number;
  reason: string;
}

function iso(value: string | undefined): string | null {
  if (!value || !value.trim()) return null;
  const t = new Date(value.trim()).getTime();
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const key = (taskId: string, start: string, end: string) => `${taskId}|${start}|${end}`;

/**
 * POST /api/time-entries/import
 * Body: { csv: string, dry_run?: boolean, tz_offset_minutes?: number }
 */
/**
 * Boards/tasks are created in the caller's ACCOUNT; imported time
 * entries are attributed to `actorId`, the person who ran the import.
 */
export async function importTimeEntriesCsv(
  req: Request,
  who: Identity,
  env: Env,
  actorId: string,
): Promise<Response> {
  requireCan(who, "time:track");
  const userId = who.accountId;
  // MAX_CSV_BYTES characters of CSV inside JSON: up to ~4 bytes each once escaped.
  const body = await readJson<{
    csv?: unknown;
    dry_run?: unknown;
    tz_offset_minutes?: unknown;
  }>(req, MAX_CSV_BYTES * 4 + 10_000);
  if (typeof body.csv !== "string" || !body.csv.trim()) {
    throw new HttpError(400, "csv is required");
  }
  if (body.csv.length > MAX_CSV_BYTES) throw new HttpError(413, "CSV is too large");
  const dryRun = body.dry_run === true;
  const tz =
    typeof body.tz_offset_minutes === "number" && Math.abs(body.tz_offset_minutes) <= 14 * 60
      ? Math.round(body.tz_offset_minutes)
      : 0;

  const table = parseCsv(body.csv);
  if (table.length < 2) throw new HttpError(400, "CSV has no data rows");
  if (table.length - 1 > MAX_ROWS) throw new HttpError(413, `Too many rows (max ${MAX_ROWS})`);

  const header = table[0].map((h) => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const isFull = col("started_at") >= 0 && col("ended_at") >= 0 && col("task") >= 0;
  const isTimesheet = !isFull && col("date") >= 0 && col("task") >= 0 && col("duration_seconds") >= 0;
  if (!isFull && !isTimesheet || col("board") < 0) {
    throw new HttpError(
      400,
      "Unrecognized CSV. Expected the full backup (entry_id,board,column,task,started_at,ended_at,duration_seconds) or the timesheet export (date,board,task,...,duration_seconds).",
    );
  }

  // ---- parse rows ----
  const entries: ParsedEntry[] = [];
  const problems: Problem[] = [];
  for (let i = 1; i < table.length; i++) {
    const r = table[i];
    const line = i + 1;
    const get = (name: string) => (col(name) >= 0 ? fromCsvCell((r[col(name)] ?? "").trim()) : "");
    // Names as the app stores them (no invisible or direction-changing characters).
    const board = cleanLine(get("board"));
    const task = cleanLine(get("task"));
    if (isTimesheet && /^(total|amount [a-z]{3})$/i.test(get("date"))) continue; // summary rows
    if (!board || !task) {
      problems.push({ line, reason: "board and task are required" });
      continue;
    }
    if (board.length > 100 || task.length > 500) {
      problems.push({ line, reason: "board or task name too long" });
      continue;
    }
    let startedAt: string | null;
    let endedAt: string | null;
    if (isFull) {
      startedAt = iso(get("started_at"));
      endedAt = iso(get("ended_at"));
    } else {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(get("date"));
      const secs = Number(get("duration_seconds"));
      if (!m || !Number.isFinite(secs) || secs <= 0) {
        problems.push({ line, reason: "needs a YYYY-MM-DD date and positive duration_seconds" });
        continue;
      }
      if (secs > MAX_ENTRY_SECONDS) {
        problems.push({ line, reason: "duration_seconds is more than 7 days" });
        continue;
      }
      // 09:00 on that day in the user's timezone, expressed in UTC.
      const startMs = Date.UTC(+m[1], +m[2] - 1, +m[3], 9, 0, 0) - tz * 60_000;
      const dateProblem = entryProblem(startMs, startMs + Math.round(secs) * 1000, Date.now(), true);
      if (dateProblem) {
        problems.push({ line, reason: dateProblem });
        continue;
      }
      startedAt = new Date(startMs).toISOString();
      endedAt = new Date(startMs + Math.round(secs) * 1000).toISOString();
    }
    if (!startedAt || !endedAt || new Date(endedAt) <= new Date(startedAt)) {
      problems.push({ line, reason: "invalid or non-increasing started_at/ended_at" });
      continue;
    }
    const bounds = entryProblem(Date.parse(startedAt), Date.parse(endedAt), Date.now(), !isFull);
    if (bounds) {
      problems.push({ line, reason: bounds });
      continue;
    }
    entries.push({
      line,
      board,
      column: isFull ? get("column") || null : null,
      task,
      startedAt,
      endedAt,
      entryId: isFull ? get("entry_id") || null : null,
    });
  }

  // ---- load current state (a handful of queries, independent of row count) ----
  // Only boards the importer may see take part: a hidden board is neither matched
  // nor revealed (its name is simply "unknown"), and a narrowed member never
  // creates boards (they would have no client, so no one in scope could see them).
  const narrowed = isNarrowed(who);
  const vis = visibleBoards(who, "b");
  const boardRows = await env.DB.prepare(`SELECT b.id, b.name FROM boards b WHERE ${vis.sql}`)
    .bind(...vis.binds)
    .all<{ id: string; name: string }>();
  const colRows = await env.DB.prepare(
    `SELECT c.id, c.board_id, c.name FROM columns c JOIN boards b ON b.id = c.board_id
      WHERE ${vis.sql} ORDER BY c.position ASC`,
  )
    .bind(...vis.binds)
    .all<{ id: string; board_id: string; name: string }>();
  const taskRows = await env.DB.prepare(
    `SELECT t.id, t.title, t.column_id, t.position, c.board_id
       FROM tasks t JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id
      WHERE ${vis.sql}`,
  )
    .bind(...vis.binds)
    .all<{ id: string; title: string; column_id: string; position: number; board_id: string }>();
  // Duplicates are detected among the entries the importer can see (by entry_id
  // or by task + start + end). The file's entry_id is never stored: every
  // imported entry gets a new id, so dedupe by id holds only for a backup of
  // this same account.
  const entryRows = await env.DB.prepare(
    `SELECT te.id, te.task_id, te.started_at, te.ended_at FROM time_entries te
       JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE ${vis.sql} AND (? IS NULL OR te.user_id = ?)`,
  )
    // A member who may not see colleagues' activity is compared with their own entries only
    // (a dry run must not confirm a colleague's entry).
    .bind(...vis.binds, ownHoursOnly(who) ? who.actorId : null, ownHoursOnly(who) ? who.actorId : null)
    .all<{ id: string; task_id: string; started_at: string; ended_at: string | null }>();

  // Cleaned like the names in the file, so a name stored before cleaning still matches.
  const norm = (s: string) => cleanLine(s).toLowerCase();
  const boardByName = new Map(boardRows.results.map((b) => [norm(b.name), b.id]));
  const columnsOfBoard = new Map<string, { id: string; name: string }[]>();
  for (const c of colRows.results) {
    const arr = columnsOfBoard.get(c.board_id) ?? [];
    arr.push({ id: c.id, name: c.name });
    columnsOfBoard.set(c.board_id, arr);
  }
  const taskByName = new Map<string, string>(); // `${boardId}|${title}` -> id
  const nextPos = new Map<string, number>(); // columnId -> next position
  for (const t of taskRows.results) {
    const k = `${t.board_id}|${norm(t.title)}`;
    if (!taskByName.has(k)) taskByName.set(k, t.id);
  }
  // New tasks go after the last card: positions are sparse (moves leave gaps), so the
  // next one is the column's highest position + 1, not its card count.
  for (const t of taskRows.results) {
    nextPos.set(t.column_id, Math.max(nextPos.get(t.column_id) ?? 0, t.position + 1));
  }

  const seen = new Set<string>();
  const seenIds = new Set(entryRows.results.map((e) => e.id));
  for (const e of entryRows.results) {
    if (e.ended_at) {
      seen.add(
        key(e.task_id, new Date(e.started_at).toISOString(), new Date(e.ended_at).toISOString()),
      );
    }
  }

  // ---- plan ----
  const stmts: D1PreparedStatement[] = [];
  let firstTask: { index: number; params: Parameters<typeof buildInsertTaskStmt>[1] } | null = null;
  let createdBoards = 0;
  // Free keeps to FREE_BOARD_LIMIT boards: lines for a new board are skipped.
  const boardRoom = hasFeature(who, "boards")
    ? Infinity
    : FREE_BOARD_LIMIT -
      ((await env.DB.prepare("SELECT COUNT(*) AS n FROM boards WHERE user_id = ?").bind(userId).first<{ n: number }>())?.n ?? 0);
  let createdTasks = 0;
  let imported = 0;
  let duplicates = 0;

  for (const e of entries) {
    let boardId = boardByName.get(norm(e.board));
    if (!boardId && narrowed) {
      problems.push({ line: e.line, reason: "board not found among your clients' boards" });
      continue;
    }
    if (!boardId && createdBoards >= boardRoom) {
      problems.push({ line: e.line, reason: "a new board needs Pro (Free has one board); import into your board's name" });
      continue;
    }
    if (!boardId) {
      boardId = newId();
      boardByName.set(norm(e.board), boardId);
      createdBoards++;
      stmts.push(
        boardRoom === Infinity
          ? env.DB.prepare("INSERT INTO boards (id, user_id, name) VALUES (?, ?, ?)").bind(boardId, userId, e.board)
          : // Free: re-checked in the statement itself, so a board created in
            // parallel cannot push the account past the limit (the batch then
            // fails on the missing board and nothing of it lands).
            env.DB.prepare(
              `INSERT INTO boards (id, user_id, name) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM boards WHERE user_id = ?) < ?`,
            ).bind(boardId, userId, e.board, userId, FREE_BOARD_LIMIT),
      );
    }
    let cols = columnsOfBoard.get(boardId);
    if (!cols || cols.length === 0) {
      const created = ["To Do", "In Progress", "Done"].map((name) => ({ id: newId(), name }));
      created.forEach((c, i) =>
        stmts.push(
          env.DB.prepare(
            "INSERT INTO columns (id, board_id, name, position) VALUES (?, ?, ?, ?)",
          ).bind(c.id, boardId, c.name, i),
        ),
      );
      columnsOfBoard.set(boardId, created);
      cols = created;
    }

    const taskKey = `${boardId}|${norm(e.task)}`;
    let taskId = taskByName.get(taskKey);
    if (!taskId) {
      if (createdTasks >= MAX_NEW_TASKS) {
        throw new HttpError(413, `This file would create more than ${MAX_NEW_TASKS} new tasks; split it into smaller files`);
      }
      taskId = newId();
      taskByName.set(taskKey, taskId);
      createdTasks++;
      const target =
        (e.column && cols.find((c) => norm(c.name) === norm(e.column!))) || cols[0];
      const pos = nextPos.get(target.id) ?? 0;
      nextPos.set(target.id, pos + 1);
      const params = {
        id: taskId,
        columnId: target.id,
        title: e.task,
        description: null,
        position: pos,
        source: "manual" as const,
        originVoiceNoteId: null,
      };
      if (!firstTask) firstTask = { index: stmts.length, params };
      stmts.push(buildInsertTaskStmt(env, params));
    }

    const k = key(taskId, e.startedAt, e.endedAt);
    if (seen.has(k) || (e.entryId && seenIds.has(e.entryId))) {
      duplicates++;
      continue;
    }
    seen.add(k);
    // Always a new id: the file's entry_id only tells a duplicate of an entry already in
    // this account (skipped above). Reusing it would fail on an id held by another
    // account, and checking the whole database for it would tell the importer whether
    // that id exists somewhere.
    const entryId = newId();
    if (e.entryId) seenIds.add(e.entryId);
    const duration = Math.max(
      0,
      Math.round((new Date(e.endedAt).getTime() - new Date(e.startedAt).getTime()) / 1000),
    );
    stmts.push(
      // With the board client's current rate as the snapshot, like a tracked entry: a
      // later client change must not reprice imported hours.
      env.DB.prepare(
        `INSERT INTO time_entries (id, task_id, user_id, started_at, ended_at, duration_seconds, rate_minor, currency)
         SELECT ?, ?, ?, ?, ?, ?, cl.rate_minor, CASE WHEN cl.rate_minor IS NOT NULL THEN cl.currency END
           FROM (SELECT 1) LEFT JOIN boards b ON b.id = ? LEFT JOIN clients cl ON cl.id = b.client_id`,
      ).bind(entryId, taskId, actorId, e.startedAt, e.endedAt, duration, boardId),
    );
    imported++;
  }

  // The account's task cap (also on a dry run, so the preview says so). The first new
  // task checks it again inside its insert; the chunks after it are not one transaction,
  // so a parallel write can pass the cap by at most one import's worth.
  if (firstTask) {
    const quota = await requireTaskSlots(env, who, createdTasks);
    stmts[firstTask.index] = buildInsertTaskStmt(env, { ...firstTask.params, quota });
  }

  if (!dryRun) {
    // Statements are ordered parents-first (board, columns, task, entry), so
    // chunking is safe; a re-run after a failure skips what already landed.
    try {
      for (let i = 0; i < stmts.length; i += CHUNK) {
        await env.DB.batch(stmts.slice(i, i + CHUNK));
      }
    } catch (e) {
      // Only if a parallel write filled the account after the check above: chunks before
      // the first new task may have landed (a re-run skips them as duplicates).
      if (isTaskLimitViolation(e)) {
        const err = taskLimitError(who);
        throw new HttpError(403, `${err.message} Part of the file may have been imported already.`, "task_limit");
      }
      throw e;
    }
  }

  return json({
    dry_run: dryRun,
    format: isFull ? "full" : "timesheet",
    rows: table.length - 1,
    imported,
    skipped_duplicates: duplicates,
    created_boards: createdBoards,
    created_tasks: createdTasks,
    invalid: problems.length,
    problems: problems.slice(0, 20),
  });
}
