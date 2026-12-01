import type { Env } from "./env.ts";
import { HttpError } from "./util.ts";
import type { Identity } from "./auth.ts";

// Ownership guards. Every mutation resolves the owning user_id through the
// board relationship and rejects anything the session user does not own.

export async function assertClientOwner(
  env: Env,
  who: Identity,
  clientId: string,
): Promise<void> {
  const row = await env.DB.prepare("SELECT 1 FROM clients WHERE id = ? AND user_id = ?")
    .bind(clientId, who.accountId)
    .first();
  if (!row) throw new HttpError(404, "Client not found");
}

export async function assertBoardOwner(
  env: Env,
  who: Identity,
  boardId: string,
): Promise<void> {
  const row = await env.DB.prepare(
    "SELECT 1 FROM boards WHERE id = ? AND user_id = ?",
  )
    .bind(boardId, who.accountId)
    .first();
  if (!row) throw new HttpError(404, "Board not found");
}

export async function assertColumnOwner(
  env: Env,
  who: Identity,
  columnId: string,
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT 1 FROM columns c
       JOIN boards b ON b.id = c.board_id
      WHERE c.id = ? AND b.user_id = ?`,
  )
    .bind(columnId, who.accountId)
    .first();
  if (!row) throw new HttpError(404, "Column not found");
}

export async function assertTaskOwner(
  env: Env,
  who: Identity,
  taskId: string,
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT 1 FROM tasks t
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE t.id = ? AND b.user_id = ?`,
  )
    .bind(taskId, who.accountId)
    .first();
  if (!row) throw new HttpError(404, "Task not found");
}

/**
 * Edit/delete rights on a time entry: it must belong to the caller's account
 * (404 otherwise); a member may only change their own entries, the owner may
 * change any entry on the account (403 for a member touching someone else's).
 */
export async function assertTimeEntryAccess(
  env: Env,
  who: Identity,
  entryId: string,
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT te.user_id FROM time_entries te
       JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE te.id = ? AND b.user_id = ?`,
  )
    .bind(entryId, who.accountId)
    .first<{ user_id: string }>();
  if (!row) throw new HttpError(404, "Time entry not found");
  const isOwner = who.actorId === who.accountId;
  if (!isOwner && row.user_id !== who.actorId) {
    throw new HttpError(403, "You can only change your own time entries");
  }
}

export async function assertChecklistItemOwner(
  env: Env,
  who: Identity,
  itemId: string,
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT 1 FROM task_checklist_items i
       JOIN tasks t ON t.id = i.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE i.id = ? AND b.user_id = ?`,
  )
    .bind(itemId, who.accountId)
    .first();
  if (!row) throw new HttpError(404, "Checklist item not found");
}
