import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import { assertTaskVisible } from "../db.ts";
import { requireCan } from "../permissions.ts";
import { requirePlan } from "../plan.ts";
import { HttpError, json, newId, readJson, requireString } from "../util.ts";

// Relations between two tasks: "blocks" (from blocks to), "related" and
// "duplicate" (either order). Shared by the REST routes below and the MCP
// link_tasks / unlink_tasks tools. Linking by hand is a Pro feature; links
// that already exist stay visible and removable on any plan.

export type Relation = "blocks" | "related" | "duplicate";

function parseRelation(v: unknown): Relation {
  if (v === "blocks" || v === "related" || v === "duplicate") return v;
  throw new HttpError(400, "relation_type must be blocks, related or duplicate");
}

export async function createLink(env: Env, who: Identity, from: string, to: string, rel: unknown): Promise<Relation> {
  requireCan(who, "content:write");
  const relation = parseRelation(rel);
  if (from === to) throw new HttpError(400, "A task cannot link to itself");
  await assertTaskVisible(env, who, from);
  await assertTaskVisible(env, who, to);
  requirePlan(who, "links");
  await env.DB.prepare(
    "INSERT OR IGNORE INTO task_links (id, from_task_id, to_task_id, relation_type) VALUES (?, ?, ?, ?)",
  )
    .bind(newId(), from, to, relation)
    .run();
  return relation;
}

/** Removes the pair's relation (any order, except that "blocks" keeps its direction); all of them when rel is null. */
export async function removeLink(env: Env, who: Identity, from: string, to: string, rel: unknown): Promise<number> {
  requireCan(who, "content:write");
  const relation = rel === undefined || rel === null || rel === "" ? null : parseRelation(rel);
  await assertTaskVisible(env, who, from);
  await assertTaskVisible(env, who, to);
  const res = await env.DB.prepare(
    `DELETE FROM task_links
      WHERE ((from_task_id = ?1 AND to_task_id = ?2)
          OR (from_task_id = ?2 AND to_task_id = ?1 AND relation_type != 'blocks'))
        AND (?3 IS NULL OR relation_type = ?3)`,
  )
    .bind(from, to, relation)
    .run();
  return res.meta.changes ?? 0;
}

/**
 * POST /api/tasks/:id/links - { task_id, relation_type, direction? }.
 * direction "incoming" means the other task is the source ("is blocked by").
 */
export async function addTaskLink(req: Request, taskId: string, who: Identity, env: Env): Promise<Response> {
  const body = await readJson<{ task_id?: unknown; relation_type?: unknown; direction?: unknown }>(req);
  const other = requireString(body.task_id, "task_id", { max: 100 });
  const incoming = body.direction === "incoming";
  const relation = await createLink(env, who, incoming ? other : taskId, incoming ? taskId : other, body.relation_type);
  return json({ ok: true, relation_type: relation }, { status: 201 });
}

/** DELETE /api/tasks/:id/links?task_id=&relation_type=&direction= */
export async function deleteTaskLink(url: URL, taskId: string, who: Identity, env: Env): Promise<Response> {
  const other = requireString(url.searchParams.get("task_id"), "task_id", { max: 100 });
  const incoming = url.searchParams.get("direction") === "incoming";
  const removed = await removeLink(
    env,
    who,
    incoming ? other : taskId,
    incoming ? taskId : other,
    url.searchParams.get("relation_type"),
  );
  return json({ ok: true, removed });
}
