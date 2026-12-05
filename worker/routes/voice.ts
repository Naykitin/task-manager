import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import { visibleBoards } from "../permissions.ts";
import { hasFeature, isTaskLimitViolation, requireTaskSlots, taskLimitError, VOICE_NOTE_LIMIT } from "../plan.ts";
import type { ApplyLinkInput, ApplyNewTaskInput, VoiceNote } from "../../shared/types.ts";
import { buildInsertTaskStmt, getProjectSnapshot, loadTask } from "./tasks.ts";
import { structureTranscript } from "../lib/structuring.ts";
import { isVoiceEnabled, resolveAnthropicKey } from "./settings.ts";
import { HttpError, json, newId, nowIso, readJson, requireString } from "../util.ts";

const RELATION_TYPES = ["blocks", "related", "duplicate"];
const DIRECTIONS = ["this_blocks_that", "that_blocks_this"];

/**
 * GET /api/voice-notes/availability - whether this user can use Voice Inbox:
 * they must have switched it on in Settings AND an Anthropic key must be
 * available (their own saved key, or the server-wide secret).
 */
export async function getVoiceAvailability(env: Env, userId: string): Promise<Response> {
  const available =
    (await isVoiceEnabled(env, userId)) && (await resolveAnthropicKey(env, userId)) !== null;
  return json({ available });
}

/** POST /api/voice-notes — store a raw transcript, status starts as 'pending'. */
export async function createVoiceNote(
  req: Request,
  who: Identity,
  env: Env,
): Promise<Response> {
  const userId = who.accountId;
  const body = await readJson<{ transcript?: string; audio_url?: string }>(req);
  const transcript = requireString(body.transcript, "transcript", { max: 20_000 });
  // Only a short http(s) link is kept (it is never fetched by the server).
  const audioUrl =
    typeof body.audio_url === "string" && body.audio_url.trim()
      ? body.audio_url.trim()
      : null;
  if (audioUrl && (audioUrl.length > 2000 || !/^https?:\/\//i.test(audioUrl))) {
    throw new HttpError(400, "audio_url must be an http(s) link of at most 2000 characters");
  }

  const id = newId();
  // A cap per account, checked inside the insert (see VOICE_NOTE_LIMIT).
  const limit = VOICE_NOTE_LIMIT[who.plan];
  const stored = await env.DB.prepare(
    `INSERT INTO voice_notes (id, user_id, audio_url, transcript, status, author_id)
     SELECT ?, ?, ?, ?, 'pending', ? WHERE (SELECT COUNT(*) FROM voice_notes WHERE user_id = ?) < ?`,
  )
    .bind(id, userId, audioUrl, transcript, who.actorId, userId, limit)
    .run();
  if (!stored.meta.changes) {
    throw new HttpError(
      403,
      `An account can keep at most ${limit.toLocaleString("en")} voice notes. Delete old ones first.`,
      "voice_note_limit",
    );
  }

  const note = await env.DB.prepare(
    `SELECT id, user_id, audio_url, transcript, status, created_at, reviewed_at
       FROM voice_notes WHERE id = ?`,
  )
    .bind(id)
    .first<VoiceNote>();
  return json({ note }, { status: 201 });
}

/**
 * SQL for the notes `who` may see: the owner sees every note of the account, anyone
 * else only the ones they wrote (the Voice Inbox is not tied to a board or client, so
 * a transcript about a private board must not reach a member).
 */
function noteScope(who: Identity): { sql: string; binds: unknown[] } {
  return who.role === "owner"
    ? { sql: "user_id = ?", binds: [who.accountId] }
    : { sql: "user_id = ? AND author_id = ?", binds: [who.accountId, who.actorId] };
}

/** GET /api/voice-notes?status=pending — list the voice notes the caller may see. */
export async function listVoiceNotes(
  url: URL,
  who: Identity,
  env: Env,
): Promise<Response> {
  const scope = noteScope(who);
  const status = url.searchParams.get("status");
  const validStatuses = ["pending", "reviewed", "discarded"];
  if (status && !validStatuses.includes(status)) {
    throw new HttpError(400, "Invalid status filter");
  }

  const query = status
    ? env.DB.prepare(
        `SELECT id, user_id, audio_url, transcript, status, created_at, reviewed_at
           FROM voice_notes WHERE ${scope.sql} AND status = ?
          ORDER BY created_at DESC`,
      ).bind(...scope.binds, status)
    : env.DB.prepare(
        `SELECT id, user_id, audio_url, transcript, status, created_at, reviewed_at
           FROM voice_notes WHERE ${scope.sql}
          ORDER BY created_at DESC`,
      ).bind(...scope.binds);

  const { results } = await query.all<VoiceNote>();
  return json({ notes: results });
}

async function assertVoiceNoteOwner(
  env: Env,
  who: Identity,
  noteId: string,
): Promise<VoiceNote> {
  const scope = noteScope(who);
  const note = await env.DB.prepare(
    `SELECT id, user_id, audio_url, transcript, status, created_at, reviewed_at
       FROM voice_notes WHERE id = ? AND ${scope.sql}`,
  )
    .bind(noteId, ...scope.binds)
    .first<VoiceNote>();
  if (!note) throw new HttpError(404, "Voice note not found");
  return note;
}

/**
 * POST /api/voice-notes/:id/discard — marks a note 'discarded' without
 * creating any tasks. Used when a note has no usable new_tasks (e.g. it
 * only produced open_questions) or the user simply rejects the suggestions.
 */
export async function discardVoiceNote(
  noteId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  await assertVoiceNoteOwner(env, who, noteId);
  // Only a pending note, like apply: one decision per note.
  const res = await env.DB.prepare(
    "UPDATE voice_notes SET status = 'discarded', reviewed_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(nowIso(), noteId)
    .run();
  if (!res.meta.changes) throw new HttpError(409, "This note was already applied or discarded");
  return json({ ok: true });
}

/**
 * Resolves the board_id that owns a column, among the boards the caller may
 * see (404 if it doesn't exist or is hidden from them).
 */
async function getColumnBoardId(
  env: Env,
  who: Identity,
  columnId: string,
): Promise<string> {
  const f = visibleBoards(who, "b");
  const row = await env.DB.prepare(
    `SELECT b.id AS board_id
       FROM columns c
       JOIN boards b ON b.id = c.board_id
      WHERE c.id = ? AND ${f.sql}`,
  )
    .bind(columnId, ...f.binds)
    .first<{ board_id: string }>();
  if (!row) throw new HttpError(404, "Column not found");
  return row.board_id;
}

/**
 * Resolves the board_id that owns a task, among the boards the caller may see
 * (404 if it doesn't exist or is hidden from them).
 */
async function getTaskBoardId(
  env: Env,
  who: Identity,
  taskId: string,
): Promise<string> {
  const f = visibleBoards(who, "b");
  const row = await env.DB.prepare(
    `SELECT b.id AS board_id
       FROM tasks t
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE t.id = ? AND ${f.sql}`,
  )
    .bind(taskId, ...f.binds)
    .first<{ board_id: string }>();
  if (!row) throw new HttpError(404, "Task not found");
  return row.board_id;
}

/**
 * POST /api/voice-notes/:id/structure — preview only. Sends the transcript
 * plus the snapshot of ONE board to Claude and returns its suggestions
 * as-is; nothing is written to tasks/task_links here.
 *
 * Boards are separate, unrelated client projects (e.g. "Ajax Systems" vs
 * "Collagenica") — the snapshot sent to the model is always scoped to the
 * requested board_id, never the user's whole project, so context never
 * mixes across clients.
 */
export async function structureVoiceNote(
  req: Request,
  noteId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  const userId = who.accountId;
  const resolved = await resolveAnthropicKey(env, userId);
  if (!resolved) {
    throw new HttpError(
      503,
      "No Anthropic API key is configured. Add one in Settings > AI & Voice.",
    );
  }

  const note = await assertVoiceNoteOwner(env, who, noteId);
  const body = await readJson<{ board_id?: string }>(req);
  const boardId = requireString(body.board_id, "board_id");

  const snapshot = await getProjectSnapshot(env, who);
  const board = snapshot.boards.find((b) => b.id === boardId);
  if (!board) throw new HttpError(404, "Board not found");

  const taskIds = new Set(board.columns.flatMap((c) => c.tasks.map((t) => t.id)));
  const boardSnapshot = {
    boards: [board],
    links: snapshot.links.filter(
      (l) => taskIds.has(l.from_task_id) && taskIds.has(l.to_task_id),
    ),
  };

  const result = await structureTranscript(note.transcript, boardSnapshot, resolved.key, board.name);
  return json(result);
}

function validateApplyLink(link: unknown): ApplyLinkInput {
  if (!link || typeof link !== "object") {
    throw new HttpError(400, "Each link must be an object");
  }
  const l = link as Record<string, unknown>;
  const taskId = requireString(l.task_id, "links[].task_id");
  if (typeof l.relation_type !== "string" || !RELATION_TYPES.includes(l.relation_type)) {
    throw new HttpError(400, "links[].relation_type must be blocks|related|duplicate");
  }
  if (typeof l.direction !== "string" || !DIRECTIONS.includes(l.direction)) {
    throw new HttpError(
      400,
      "links[].direction must be this_blocks_that|that_blocks_this",
    );
  }
  return {
    task_id: taskId,
    relation_type: l.relation_type as ApplyLinkInput["relation_type"],
    direction: l.direction as ApplyLinkInput["direction"],
  };
}

function validateApplyNewTask(input: unknown): ApplyNewTaskInput {
  if (!input || typeof input !== "object") {
    throw new HttpError(400, "Each entry in new_tasks must be an object");
  }
  const t = input as Record<string, unknown>;
  const title = requireString(t.title, "title", { max: 500 , line: true });
  const description =
    typeof t.description === "string" && t.description.trim() ? t.description.trim() : undefined;
  const columnId = requireString(t.column_id, "column_id");
  const links = Array.isArray(t.links) ? t.links.map(validateApplyLink) : [];
  return { title, description, column_id: columnId, links };
}

/**
 * POST /api/voice-notes/:id/apply — creates the reviewed/edited new_tasks
 * (with source='ai_voice' + origin_voice_note_id) and their task_links, and
 * marks the voice note 'reviewed'. Everything runs in a single D1 batch so a
 * failure never leaves a partially-applied result.
 */
export async function applyVoiceNote(
  req: Request,
  noteId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  await assertVoiceNoteOwner(env, who, noteId);
  const body = await readJson<{ new_tasks?: unknown }>(req);
  if (!Array.isArray(body.new_tasks) || body.new_tasks.length === 0) {
    throw new HttpError(400, "new_tasks must be a non-empty array");
  }
  // Same caps as bulk_create_tasks over MCP: one request cannot write without bound.
  if (body.new_tasks.length > 50) throw new HttpError(400, "At most 50 new tasks at once");
  if (body.new_tasks.some((t) => Array.isArray((t as { links?: unknown })?.links) && (t as { links: unknown[] }).links.length > 20)) {
    throw new HttpError(400, "At most 20 links per task");
  }
  // Linking tasks is Pro: on Free the proposed tasks are created, their links are not.
  // The same list is checked below and written further down, so nothing unchecked is written.
  const newTasks = body.new_tasks
    .map(validateApplyNewTask)
    .map((t) => ({ ...t, links: hasFeature(who, "links") ? (t.links ?? []) : [] }));

  // Verify ownership of every target column, resolve which board each one
  // belongs to, and — critically — verify every linked existing task
  // belongs to that SAME board. Boards are separate, unrelated client
  // projects; a link must never straddle two boards, even when both belong
  // to the same user. These are read-only checks, not part of the write batch.
  const columnIds = [...new Set(newTasks.map((t) => t.column_id))];
  const boardIdByColumn = new Map<string, string>();
  for (const columnId of columnIds) {
    boardIdByColumn.set(columnId, await getColumnBoardId(env, who, columnId));
  }
  for (const t of newTasks) {
    const targetBoardId = boardIdByColumn.get(t.column_id)!;
    for (const link of t.links) {
      const linkedTaskBoardId = await getTaskBoardId(env, who, link.task_id);
      if (linkedTaskBoardId !== targetBoardId) {
        throw new HttpError(
          400,
          `links[].task_id ${link.task_id} belongs to a different board than the target column — cross-board links are not allowed`,
        );
      }
    }
  }

  // Starting position per target column, incremented locally as tasks are
  // assigned so multiple new tasks can land in the same column in one call.
  const nextPositionByColumn = new Map<string, number>();
  for (const columnId of columnIds) {
    const row = await env.DB.prepare(
      "SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM tasks WHERE column_id = ?",
    )
      .bind(columnId)
      .first<{ pos: number }>();
    nextPositionByColumn.set(columnId, row?.pos ?? 0);
  }

  const stmts: D1PreparedStatement[] = [];
  const createdTaskIds: string[] = [];
  const quota = newTasks.length > 0 ? await requireTaskSlots(env, who, newTasks.length) : undefined;

  for (const t of newTasks) {
    const id = newId();
    const position = nextPositionByColumn.get(t.column_id) ?? 0;
    nextPositionByColumn.set(t.column_id, position + 1);

    createdTaskIds.push(id);
    stmts.push(
      buildInsertTaskStmt(env, {
        id,
        columnId: t.column_id,
        title: t.title,
        description: t.description ?? null,
        position,
        source: "ai_voice",
        originVoiceNoteId: noteId,
        quota: createdTaskIds.length === 1 ? quota : undefined,
      }),
    );

    for (const link of t.links) {
      const [fromTaskId, toTaskId] =
        link.direction === "that_blocks_this" ? [link.task_id, id] : [id, link.task_id];
      stmts.push(
        env.DB.prepare(
          // OR IGNORE: the same link proposed twice is one link, not a 500.
          "INSERT OR IGNORE INTO task_links (id, from_task_id, to_task_id, relation_type) VALUES (?, ?, ?, ?)",
        ).bind(newId(), fromTaskId, toTaskId, link.relation_type),
      );
    }
  }

  // Claim the note first: only a pending note is applied, once. A second apply (double
  // click, two tabs) finds it reviewed and creates nothing.
  const claimedAt = nowIso();
  const claimed = await env.DB.prepare(
    "UPDATE voice_notes SET status = 'reviewed', reviewed_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(claimedAt, noteId)
    .run();
  if (!claimed.meta.changes) throw new HttpError(409, "This note was already applied or discarded");
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    // Nothing of the batch was written: give the note back to the inbox.
    // Only our own claim, untouched since.
    await env.DB.prepare(
      "UPDATE voice_notes SET status = 'pending', reviewed_at = NULL WHERE id = ? AND status = 'reviewed' AND reviewed_at = ?",
    )
      .bind(noteId, claimedAt)
      .run();
    if (isTaskLimitViolation(e)) throw taskLimitError(who);
    throw e;
  }

  const tasks = await Promise.all(createdTaskIds.map((id) => loadTask(env, id, null, who)));
  return json({ tasks });
}
