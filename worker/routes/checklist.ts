import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import type { ChecklistItem } from "../../shared/types.ts";
import { assertChecklistItemVisible, assertTaskVisible } from "../db.ts";
import { requireCan } from "../permissions.ts";
import { HttpError, json, newId, readJson, requireString } from "../util.ts";
import { baseOf, casUpdate, conflictBody, type FieldWrite } from "../lib/editConflict.ts";

export const MAX_ITEMS_PER_TASK = 100;
export const MAX_TEXT = 500;

const COLS = "id, task_id, text, done, position";

function toItem(r: Omit<ChecklistItem, "done"> & { done: number }): ChecklistItem {
  return { ...r, done: r.done === 1 };
}

export async function listItems(env: Env, taskId: string): Promise<ChecklistItem[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${COLS} FROM task_checklist_items WHERE task_id = ? ORDER BY position ASC, created_at ASC`,
  )
    .bind(taskId)
    .all<Omit<ChecklistItem, "done"> & { done: number }>();
  return results.map(toItem);
}

/** Adds items at the end of a task's checklist (also used by the MCP tools). */
export async function addItems(
  env: Env,
  who: Identity,
  taskId: string,
  texts: unknown[],
): Promise<ChecklistItem[]> {
  requireCan(who, "content:write");
  await assertTaskVisible(env, who, taskId);
  if (texts.length === 0) throw new HttpError(400, "Provide at least one item");
  const clean = texts.map((t) => requireString(t, "text", { max: MAX_TEXT , line: true }));

  const cur = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS maxpos FROM task_checklist_items WHERE task_id = ?",
  )
    .bind(taskId)
    .first<{ n: number; maxpos: number }>();
  if ((cur?.n ?? 0) + clean.length > MAX_ITEMS_PER_TASK) {
    throw new HttpError(400, `A task can have at most ${MAX_ITEMS_PER_TASK} steps`);
  }

  let pos = (cur?.maxpos ?? -1) + 1;
  const created: ChecklistItem[] = [];
  // The cap is checked again inside the insert, so parallel requests cannot pass it
  // together: the first row goes in only if all n fit, and every later row only if the
  // first went in. The batch is one transaction, so all rows are stored or none.
  const n = clean.length;
  const stmts = clean.map((text, k) => {
    const item: ChecklistItem = { id: newId(), task_id: taskId, text, done: false, position: pos++ };
    created.push(item);
    return k === 0
      ? env.DB.prepare(
          `INSERT INTO task_checklist_items (id, task_id, text, done, position)
           SELECT ?, ?, ?, 0, ? WHERE (SELECT COUNT(*) FROM task_checklist_items WHERE task_id = ?) <= ?`,
        ).bind(item.id, taskId, text, item.position, taskId, MAX_ITEMS_PER_TASK - n)
      : env.DB.prepare(
          `INSERT INTO task_checklist_items (id, task_id, text, done, position)
           SELECT ?, ?, ?, 0, ? WHERE EXISTS (SELECT 1 FROM task_checklist_items WHERE id = ?)`,
        ).bind(item.id, taskId, text, item.position, created[0].id);
  });
  const results = await env.DB.batch(stmts);
  if (!results[0].meta.changes) throw new HttpError(400, `A task can have at most ${MAX_ITEMS_PER_TASK} steps`);
  return created;
}

/** POST /api/tasks/:id/checklist - { text } or { items: string[] }. */
export async function createItems(
  req: Request,
  taskId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  const body = await readJson<{ text?: unknown; items?: unknown }>(req);
  const texts = Array.isArray(body.items) ? body.items : [body.text];
  const items = await addItems(env, who, taskId, texts);
  return json({ items }, { status: 201 });
}

/** PATCH /api/checklist/:id - { text?, done? }. */
export async function updateItem(
  req: Request,
  itemId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:write");
  await assertChecklistItemVisible(env, who, itemId);
  const body = await readJson<{ text?: unknown; done?: unknown; base?: unknown; force?: boolean }>(req);
  // Renaming starts from the current text: `base.text` catches a colleague's rename made
  // meanwhile (lib/editConflict.ts). Ticking a step is an action: the last click wins.
  const base = baseOf(body);
  const writes: FieldWrite[] = [];
  if (body.text !== undefined) {
    writes.push({
      field: "text",
      cols: ["text"],
      values: [requireString(body.text, "text", { max: MAX_TEXT , line: true })],
      base: base && typeof base.text === "string" ? [base.text.trim()] : undefined,
    });
  }
  if (body.done !== undefined) {
    if (typeof body.done !== "boolean") throw new HttpError(400, "done must be true or false");
    writes.push({ field: "done", cols: ["done"], values: [body.done ? 1 : 0] });
  }
  if (writes.length === 0) throw new HttpError(400, "Nothing to update");
  const r = await casUpdate(env, { table: "task_checklist_items", id: itemId, writes, force: body.force === true });
  const row = await env.DB.prepare(`SELECT ${COLS} FROM task_checklist_items WHERE id = ?`)
    .bind(itemId)
    .first<Omit<ChecklistItem, "done"> & { done: number }>();
  if (!row) throw new HttpError(404, "Item not found"); // deleted meanwhile
  if (!r.ok) return json(conflictBody(r.conflicts, { item: toItem(row) }), { status: 409 });
  return json({ item: toItem(row) });
}

/** DELETE /api/checklist/:id */
export async function deleteItem(
  itemId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:delete");
  await assertChecklistItemVisible(env, who, itemId);
  await env.DB.prepare("DELETE FROM task_checklist_items WHERE id = ?").bind(itemId).run();
  return json({ ok: true });
}

/**
 * PUT /api/tasks/:id/checklist/order - { item_ids } in the desired order.
 * Unlisted items keep their relative order after the listed ones.
 */
export async function reorderItems(
  req: Request,
  taskId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireCan(who, "content:write");
  await assertTaskVisible(env, who, taskId);
  const body = await readJson<{ item_ids?: unknown }>(req);
  if (
    !Array.isArray(body.item_ids) ||
    body.item_ids.length === 0 ||
    body.item_ids.some((x) => typeof x !== "string")
  ) {
    throw new HttpError(400, "item_ids must be a non-empty array of ids");
  }
  const existing = await listItems(env, taskId);
  const known = new Set(existing.map((i) => i.id));
  const requested = [...new Set(body.item_ids as string[])];
  if (requested.some((id) => !known.has(id))) {
    throw new HttpError(400, "item_ids contains an item that is not on this task");
  }
  const listed = new Set(requested);
  const order = [...requested, ...existing.map((i) => i.id).filter((id) => !listed.has(id))];
  await env.DB.batch(
    order.map((id, i) =>
      env.DB.prepare(
        "UPDATE task_checklist_items SET position = ? WHERE id = ? AND task_id = ?",
      ).bind(i, id, taskId),
    ),
  );
  return json({ items: await listItems(env, taskId) });
}
