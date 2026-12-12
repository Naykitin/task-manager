// Board task counts kept by triggers (migrations/0034_board_task_counts.sql): after every
// way of creating, moving and deleting tasks, boards.task_count equals a live count, and
// the task cap (plan.ts ACCOUNT_TASK_COUNT) equals the account's live number of tasks.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_TASK_COUNT } from "../worker/plan.ts";
import { type AccountData, addMember, api, callTool, createApiKey, ok, seedAccount, type Session } from "./helpers.ts";

/** Boards whose stored count differs from a live count (empty = consistent). */
async function drift(): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, task_count, live FROM (
       SELECT b.id, b.task_count,
              (SELECT COUNT(*) FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id = b.id) AS live
         FROM boards b)
      WHERE task_count <> live`,
  ).all();
  return results;
}

async function accountCount(accountId: string): Promise<{ stored: number; live: number }> {
  return (await env.DB.prepare(
    `SELECT ${ACCOUNT_TASK_COUNT} AS stored,
            (SELECT COUNT(*) FROM tasks t JOIN columns c ON c.id = t.column_id
               JOIN boards b ON b.id = c.board_id WHERE b.user_id = ?) AS live`,
  )
    .bind(accountId, accountId)
    .first<{ stored: number; live: number }>())!;
}

async function consistent(accountId: string): Promise<void> {
  expect(await drift()).toEqual([]);
  const n = await accountCount(accountId);
  expect(n.stored).toBe(n.live);
}

async function boardCount(boardId: string): Promise<number> {
  return (await env.DB.prepare("SELECT task_count FROM boards WHERE id = ?").bind(boardId).first<{ task_count: number }>())!.task_count;
}

let A: AccountData;
let B: AccountData;
let member: Session;

beforeAll(async () => {
  A = await seedAccount("counts");
  B = await seedAccount("counts-other");
  member = await addMember(A.owner, "member-counts@example.test", "member");
});

describe("stored board task counts", () => {
  it("start with the seeded tasks", async () => {
    expect(await boardCount(A.boardId)).toBeGreaterThan(0);
    await consistent(A.owner.id);
    await consistent(B.owner.id);
  });

  it("follow a task created over REST, by a member too", async () => {
    const before = await boardCount(A.boardId);
    await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: "One" } });
    await ok("/api/tasks", { method: "POST", as: member, body: { column_id: A.columnId, title: "Two" } });
    expect(await boardCount(A.boardId)).toBe(before + 2);
    await consistent(A.owner.id);
  });

  it("follow bulk_create_tasks over MCP", async () => {
    const before = await boardCount(A.boardId);
    const key = await createApiKey(A.owner);
    const r = await callTool(key, "bulk_create_tasks", {
      board_id: A.boardId,
      tasks: [{ title: "Bulk 1" }, { title: "Bulk 2" }, { title: "Bulk 3" }],
    });
    expect(r.isError, r.text).toBe(false);
    expect(await boardCount(A.boardId)).toBe(before + 3);
    await consistent(A.owner.id);
  });

  it("follow a CSV import that creates a board and its tasks", async () => {
    const csv = "date,board,task,duration_seconds\n2026-11-20,Imported board,Imp 1,60\n2026-11-20,Imported board,Imp 2,60\n";
    const r = await api("/api/time-entries/import", { method: "POST", as: A.owner, body: { csv } });
    expect(r.status).toBe(200);
    const board = await env.DB.prepare("SELECT id FROM boards WHERE user_id = ? AND name = 'Imported board'")
      .bind(A.owner.id)
      .first<{ id: string }>();
    expect(await boardCount(board!.id)).toBe(2);
    await consistent(A.owner.id);
  });

  it("follow moves within a board and to another board of the account", async () => {
    const total = (await accountCount(A.owner.id)).stored;
    const board = (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board;
    const other = (await ok(`/api/boards/${A.otherBoardId}`, { as: A.owner })).board;
    const t = await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: "Mover" } });
    const [from, to] = [await boardCount(A.boardId), await boardCount(A.otherBoardId)];
    await ok(`/api/tasks/${t.task.id}/move`, { method: "PATCH", as: A.owner, body: { column_id: board.columns[1].id, position: 0 } });
    expect(await boardCount(A.boardId)).toBe(from);
    await ok(`/api/tasks/${t.task.id}/move`, { method: "PATCH", as: A.owner, body: { column_id: other.columns[0].id, position: 0 } });
    expect(await boardCount(A.boardId)).toBe(from - 1);
    expect(await boardCount(A.otherBoardId)).toBe(to + 1);
    expect((await accountCount(A.owner.id)).stored).toBe(total + 1);
    await consistent(A.owner.id);
  });

  it("follow deletes of a task, a column and a board", async () => {
    const t = await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: "Doomed" } });
    await ok(`/api/tasks/${t.task.id}`, { method: "DELETE", as: A.owner });
    await consistent(A.owner.id);

    const col = await ok("/api/columns", { method: "POST", as: A.owner, body: { board_id: A.boardId, name: "Temp" } });
    for (const title of ["c1", "c2"]) {
      await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: col.column.id, title } });
    }
    const before = await boardCount(A.boardId);
    await ok(`/api/columns/${col.column.id}`, { method: "DELETE", as: A.owner });
    expect(await boardCount(A.boardId)).toBe(before - 2);
    await consistent(A.owner.id);

    const total = (await accountCount(A.owner.id)).stored;
    const gone = await boardCount(A.otherBoardId);
    await ok(`/api/boards/${A.otherBoardId}`, { method: "DELETE", as: A.owner });
    expect((await accountCount(A.owner.id)).stored).toBe(total - gone);
    await consistent(A.owner.id);
  });

  it("stay right when a column's tasks go by a foreign-key cascade", async () => {
    const col = await ok("/api/columns", { method: "POST", as: A.owner, body: { board_id: A.boardId, name: "Cascade" } });
    await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: col.column.id, title: "x" } });
    const before = await boardCount(A.boardId);
    // Not what the app does (it deletes tasks first): the trigger must cope either way.
    await env.DB.prepare("DELETE FROM columns WHERE id = ?").bind(col.column.id).run();
    const left = (await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE column_id = ?").bind(col.column.id).first<{ n: number }>())!.n;
    expect(await boardCount(A.boardId)).toBe(before - 1 + left);
    await env.DB.prepare("DELETE FROM tasks WHERE column_id = ?").bind(col.column.id).run();
    await consistent(A.owner.id);
  });

  it("follow a column moved to another board", async () => {
    const board = (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board;
    const [from, to] = [await boardCount(A.boardId), await boardCount(A.defaultBoardId)];
    const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE column_id = ?").bind(board.columns[0].id).first<{ n: number }>())!.n;
    // No route moves a column today; the trigger keeps the count right if one ever does.
    await env.DB.prepare("UPDATE columns SET board_id = ? WHERE id = ?").bind(A.defaultBoardId, board.columns[0].id).run();
    expect(await boardCount(A.boardId)).toBe(from - n);
    expect(await boardCount(A.defaultBoardId)).toBe(to + n);
    await env.DB.prepare("UPDATE columns SET board_id = ? WHERE id = ?").bind(A.boardId, board.columns[0].id).run();
    await consistent(A.owner.id);
  });

  it("leave the other account alone, and go with the account when it is deleted", async () => {
    await consistent(B.owner.id);
    const r = await api("/api/account/delete", {
      method: "POST",
      as: B.owner,
      body: { password: "correct horse battery staple", confirm: "DELETE" },
    });
    expect(r.status).toBe(200);
    expect(await accountCount(B.owner.id)).toEqual({ stored: 0, live: 0 });
    await consistent(A.owner.id);
  });
});
