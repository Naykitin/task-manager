import type { Env } from "./env.ts";
import { HttpError } from "./util.ts";
import type { Identity } from "./auth.ts";
import { can, visibleBoards, visibleClients } from "./permissions.ts";

// Visibility guards. Every read or mutation resolves the owning board of an
// entity and checks it against what the caller may see (permissions.ts):
// anything outside the account, or hidden from a viewer, is a 404. Whether the
// caller may WRITE is a separate check (requireCan) done by the route first.

export async function assertClientVisible(
  env: Env,
  who: Identity,
  clientId: string,
): Promise<void> {
  const f = visibleClients(who, "c");
  const row = await env.DB.prepare(`SELECT 1 FROM clients c WHERE c.id = ? AND ${f.sql}`)
    .bind(clientId, ...f.binds)
    .first();
  if (!row) throw new HttpError(404, "Client not found");
}

export async function assertBoardVisible(
  env: Env,
  who: Identity,
  boardId: string,
): Promise<void> {
  const f = visibleBoards(who, "b");
  const row = await env.DB.prepare(`SELECT 1 FROM boards b WHERE b.id = ? AND ${f.sql}`)
    .bind(boardId, ...f.binds)
    .first();
  if (!row) throw new HttpError(404, "Board not found");
}

export async function assertColumnVisible(
  env: Env,
  who: Identity,
  columnId: string,
): Promise<void> {
  const f = visibleBoards(who, "b");
  const row = await env.DB.prepare(
    `SELECT 1 FROM columns c
       JOIN boards b ON b.id = c.board_id
      WHERE c.id = ? AND ${f.sql}`,
  )
    .bind(columnId, ...f.binds)
    .first();
  if (!row) throw new HttpError(404, "Column not found");
}

export async function assertTaskVisible(
  env: Env,
  who: Identity,
  taskId: string,
): Promise<void> {
  const f = visibleBoards(who, "b");
  const row = await env.DB.prepare(
    `SELECT 1 FROM tasks t
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE t.id = ? AND ${f.sql}`,
  )
    .bind(taskId, ...f.binds)
    .first();
  if (!row) throw new HttpError(404, "Task not found");
}

/**
 * Edit/delete rights on a time entry. The entry must be on a board the caller
 * can see (404 otherwise). The caller needs time:track for their own entries
 * and time:edit_any for someone else's (403 for a member touching another
 * person's entry; a viewer can never change time).
 */
export async function assertTimeEntryAccess(
  env: Env,
  who: Identity,
  entryId: string,
): Promise<void> {
  const f = visibleBoards(who, "b");
  const row = await env.DB.prepare(
    `SELECT te.user_id FROM time_entries te
       JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE te.id = ? AND ${f.sql}`,
  )
    .bind(entryId, ...f.binds)
    .first<{ user_id: string }>();
  if (!row) throw new HttpError(404, "Time entry not found");
  if (row.user_id === who.actorId) {
    if (!can(who, "time:track")) throw new HttpError(403, "You do not have permission to do this");
  } else if (!can(who, "time:edit_any")) {
    throw new HttpError(403, "You can only change your own time entries");
  }
}

export async function assertChecklistItemVisible(
  env: Env,
  who: Identity,
  itemId: string,
): Promise<void> {
  const f = visibleBoards(who, "b");
  const row = await env.DB.prepare(
    `SELECT 1 FROM task_checklist_items i
       JOIN tasks t ON t.id = i.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE i.id = ? AND ${f.sql}`,
  )
    .bind(itemId, ...f.binds)
    .first();
  if (!row) throw new HttpError(404, "Checklist item not found");
}
