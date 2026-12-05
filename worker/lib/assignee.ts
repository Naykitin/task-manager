import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import { HttpError } from "../util.ts";
import { boardInScope } from "./scope.ts";

/**
 * Checks a requested assignee for a task on `boardId` and returns the id to
 * store (null = unassigned). Allowed: the account owner, or a member (not a
 * viewer) of the same account who can see the board (private boards and client
 * lists, lib/scope.ts). Anything else, including another account's login, gets
 * the same 400, so the answer never tells whether an id exists elsewhere.
 */
export async function checkAssignee(
  env: Env,
  who: Identity,
  raw: unknown,
  boardId: string,
): Promise<string | null> {
  if (raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 100) throw new HttpError(400, "assignee_id must be a user id or null");
  const row = await env.DB.prepare(
    `SELECT id FROM users
      WHERE id = ?1 AND (id = ?2 OR (account_id = ?2 AND role = 'member'))`,
  )
    .bind(raw, who.accountId)
    .first<{ id: string }>();
  if (!row) throw new HttpError(400, "Tasks can be assigned to the owner or a member of this account");
  if (!(await boardInScope(env, row.id, boardId))) {
    throw new HttpError(400, "That person cannot see this board");
  }
  return row.id;
}

/** The board a column belongs to (the column is already known to be visible). */
export async function boardOfColumn(env: Env, columnId: string): Promise<string> {
  const row = await env.DB.prepare("SELECT board_id FROM columns WHERE id = ?").bind(columnId).first<{ board_id: string }>();
  if (!row) throw new HttpError(404, "Column not found");
  return row.board_id;
}

/** The board a task is on (the task is already known to be visible). */
export async function boardOfTask(env: Env, taskId: string): Promise<string> {
  const row = await env.DB.prepare(
    "SELECT c.board_id FROM tasks t JOIN columns c ON c.id = t.column_id WHERE t.id = ?",
  )
    .bind(taskId)
    .first<{ board_id: string }>();
  if (!row) throw new HttpError(404, "Task not found");
  return row.board_id;
}

export type { Person } from "../../shared/types.ts";
import type { Person } from "../../shared/types.ts";

/**
 * The assignee column as a SELECT expression: viewers never learn who works on
 * what (as in the Timesheet, where they do not see who tracked what). A fixed
 * string, never input.
 */
export function assigneeColumn(who: Identity, alias = "t"): string {
  return who.role === "viewer" ? "NULL AS assignee_id" : `${alias}.assignee_id`;
}

/**
 * GET /api/account/people[?board_id=] - the logins of the caller's account, for
 * assignee pickers and the initials on cards. With board_id (which must be
 * visible to the caller), each person says whether they may be assigned there.
 */
export async function listPeople(env: Env, who: Identity, boardId: string | null): Promise<Person[]> {
  // Viewers (often a client) see no colleagues, roles or who may see which board.
  if (who.role === "viewer") return [];
  const { results } = await env.DB.prepare(
    `SELECT id, email, CASE WHEN account_id IS NULL THEN 'owner' ELSE COALESCE(role, 'viewer') END AS role,
            display_name AS name, avatar, avatar_tone
       FROM users WHERE id = ?1 OR account_id = ?1
      ORDER BY account_id IS NOT NULL, email`,
  )
    .bind(who.accountId)
    .all<Person>();
  // Viewers (often the owner's clients) are listed to the owner only: they are never
  // assignable, and a member has no business with their email addresses.
  const people = who.role === "owner" ? results : results.filter((p) => p.role !== "viewer");
  if (!boardId) return people;
  const out: Person[] = [];
  for (const p of people) {
    out.push({ ...p, assignable: p.role !== "viewer" && (await boardInScope(env, p.id, boardId)) });
  }
  return out;
}
