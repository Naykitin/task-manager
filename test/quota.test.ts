// Storage caps per account from the third audit (decided 2026-12-05): Free 2,000 tasks and
// 200 voice notes, Pro 50,000 and 5,000. One account (or an agent in a loop) cannot fill
// the shared database.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TASK_LIMIT } from "../worker/plan.ts";
import { buildInsertTaskStmt } from "../worker/routes/tasks.ts";
import { isTaskLimitViolation } from "../worker/plan.ts";
import { addMember, api, callTool, createApiKey, ok, register, seedAnthropicKey, type Session } from "./helpers.ts";

/** The first column of the account's default board. */
async function firstColumn(me: Session): Promise<{ boardId: string; columnId: string; boardName: string }> {
  const boards = (await ok("/api/boards", { as: me })).boards as { id: string; name: string }[];
  const board = (await ok(`/api/boards/${boards[0].id}`, { as: me })).board;
  return { boardId: board.id, columnId: board.columns[0].id, boardName: board.name };
}

/** Fills the account up to `n` tasks straight in the database (fast). */
async function fill(columnId: string, tag: string, n: number): Promise<void> {
  await env.DB.prepare(
    `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?)
     INSERT INTO tasks (id, column_id, title, position) SELECT ? || '-' || i, ?, 'filler', i FROM seq`,
  )
    .bind(n, `fill-${tag}`, columnId)
    .run();
}

const countTasks = async (columnId: string) =>
  (await env.DB.prepare("SELECT COUNT(*) n FROM tasks WHERE column_id = ?").bind(columnId).first<{ n: number }>())!.n;

describe("the task cap", () => {
  it("a Free account stops at 2,000 tasks, over REST", async () => {
    const me = await register("quota-free-rest@example.test", { plan: "free" });
    const { columnId } = await firstColumn(me);
    await fill(columnId, "free-rest", TASK_LIMIT.free - 1 - (await countTasks(columnId)));
    expect((await api("/api/tasks", { method: "POST", as: me, body: { column_id: columnId, title: "Last one" } })).status).toBe(201);
    const res = await api("/api/tasks", { method: "POST", as: me, body: { column_id: columnId, title: "One too many" } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("task_limit");
  });

  it("over MCP a bulk create that would pass the cap creates nothing", async () => {
    const me = await register("quota-free-mcp@example.test", { plan: "free" });
    const { boardId, columnId } = await firstColumn(me);
    await fill(columnId, "free-mcp", TASK_LIMIT.free - 2 - (await countTasks(columnId)));
    const key = await createApiKey(me);
    const r = await callTool(key, "bulk_create_tasks", {
      board_id: boardId,
      column: columnId,
      tasks: [{ title: "a" }, { title: "b" }, { title: "c" }],
    });
    expect(r.isError).toBe(true);
    expect(await countTasks(columnId)).toBe(TASK_LIMIT.free - 2);
  });

  it("a CSV import that would pass the cap is refused, also as a dry run", async () => {
    const me = await register("quota-free-import@example.test", { plan: "free" });
    const { columnId, boardName } = await firstColumn(me);
    await fill(columnId, "free-import", TASK_LIMIT.free - 1 - (await countTasks(columnId)));
    const csv = `date,board,task,duration_seconds\n2026-11-20,${boardName},New A,600\n2026-11-20,${boardName},New B,600\n`;
    expect((await api("/api/time-entries/import", { method: "POST", as: me, body: { csv, dry_run: true } })).status).toBe(403);
    expect((await api("/api/time-entries/import", { method: "POST", as: me, body: { csv } })).status).toBe(403);
    expect(await countTasks(columnId)).toBe(TASK_LIMIT.free - 1);
  });

  it("is checked again inside the insert (a parallel write that passed the first check)", async () => {
    const me = await register("quota-free-guard@example.test", { plan: "free" });
    const { columnId } = await firstColumn(me);
    await fill(columnId, "free-guard", TASK_LIMIT.free - (await countTasks(columnId)));
    const stmt = buildInsertTaskStmt(env as never, {
      id: "guarded-1",
      columnId,
      title: "Past the cap",
      description: null,
      position: 0,
      source: "manual",
      originVoiceNoteId: null,
      quota: { accountId: me.id, limit: TASK_LIMIT.free, adding: 1 },
    });
    let error: unknown = null;
    await stmt.run().catch((e) => (error = e));
    expect(isTaskLimitViolation(error)).toBe(true);
    expect(await countTasks(columnId)).toBe(TASK_LIMIT.free);
  });

  it("counts the whole account: a member of a full account is refused too", async () => {
    const me = await register("quota-member-owner@example.test", { plan: "free" });
    const { columnId } = await firstColumn(me);
    // Free has no members: the owner had Pro, added a member, then went back to Free.
    const grant = await env.DB.prepare("INSERT INTO plan_grants (id, account_id, plan, reason) VALUES ('g-quota', ?, 'pro', 'tester') RETURNING id").bind(me.id).first();
    const member = await addMember(me, "quota-member@example.test", "member");
    await env.DB.prepare("DELETE FROM plan_grants WHERE id = ?").bind((grant as { id: string }).id).run();
    await fill(columnId, "member", TASK_LIMIT.free - (await countTasks(columnId)));
    const res = await api("/api/tasks", { method: "POST", as: member, body: { column_id: columnId, title: "Over" } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("task_limit");
  });

  it("Pro has room past the Free cap", async () => {
    const me = await register("quota-pro@example.test");
    const { columnId } = await firstColumn(me);
    await fill(columnId, "pro", TASK_LIMIT.free + 10);
    expect((await api("/api/tasks", { method: "POST", as: me, body: { column_id: columnId, title: "Still fine" } })).status).toBe(201);
  });
});

describe("the voice note cap", () => {
  it("a Free account keeps at most 200 voice notes", async () => {
    const me = await register("quota-voice@example.test", { plan: "free" });
    await seedAnthropicKey(me.id);
    await ok("/api/settings", { method: "PATCH", as: me, body: { voice_enabled: true } });
    await env.DB.prepare(
      `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 200)
       INSERT INTO voice_notes (id, user_id, transcript, status, author_id) SELECT 'vn-' || i, ?, 'x', 'pending', ? FROM seq`,
    )
      .bind(me.id, me.id)
      .run();
    const res = await api("/api/voice-notes", { method: "POST", as: me, body: { transcript: "one more" } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("voice_note_limit");
  });
});
