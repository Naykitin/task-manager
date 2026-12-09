// Task totals kept by triggers (migrations/0029_task_totals.sql): after every way of
// writing time and Pomodoros, tasks.tracked_seconds and tasks.pomodoro_total equal a
// live sum. A board load reads them instead of summing every entry.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type AccountData, addMember, api, ok, seedAccount, type Session } from "./helpers.ts";

/** Tasks whose stored totals differ from a live sum (empty = consistent). */
async function drift(): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, tracked_seconds, pomodoro_total, live_secs, live_pomo FROM (
       SELECT t.id, t.tracked_seconds, t.pomodoro_total,
              COALESCE((SELECT SUM(te.duration_seconds) FROM time_entries te WHERE te.task_id = t.id AND te.ended_at IS NOT NULL), 0) AS live_secs,
              (SELECT COUNT(*) FROM pomodoro_done pd WHERE pd.task_id = t.id) AS live_pomo
         FROM tasks t)
      WHERE tracked_seconds <> live_secs OR pomodoro_total <> live_pomo`,
  ).all();
  return results;
}

async function stored(taskId: string): Promise<{ tracked_seconds: number; pomodoro_total: number }> {
  return (await env.DB.prepare("SELECT tracked_seconds, pomodoro_total FROM tasks WHERE id = ?").bind(taskId).first())!;
}

let A: AccountData;
let member: Session;

beforeAll(async () => {
  A = await seedAccount("totals");
  member = await addMember(A.owner, "member-totals@example.test", "member");
});

describe("stored task totals", () => {
  it("start with the seeded entry (1.5 h)", async () => {
    expect((await stored(A.taskId)).tracked_seconds).toBe(5400);
    expect(await drift()).toEqual([]);
  });

  it("follow manual entries, edits and deletes", async () => {
    const e = await ok(`/api/tasks/${A.taskId}/time-entries`, {
      method: "POST",
      as: member,
      body: { started_at: "2026-11-03T09:00:00.000Z", ended_at: "2026-11-03T10:00:00.000Z" },
    });
    expect((await stored(A.taskId)).tracked_seconds).toBe(5400 + 3600);
    await ok(`/api/time-entries/${e.entry.id}`, { method: "PATCH", as: member, body: { ended_at: "2026-11-03T09:30:00.000Z" } });
    expect((await stored(A.taskId)).tracked_seconds).toBe(5400 + 1800);
    await ok(`/api/time-entries/${e.entry.id}`, { method: "DELETE", as: member });
    expect((await stored(A.taskId)).tracked_seconds).toBe(5400);
    expect(await drift()).toEqual([]);
  });

  it("count a timer once it stops, not while it runs", async () => {
    await ok(`/api/tasks/${A.otherTaskId}/timer/start`, { method: "POST", as: A.owner });
    // Backdate the start so the stop records a real duration.
    await env.DB.prepare("UPDATE time_entries SET started_at = ? WHERE task_id = ? AND ended_at IS NULL")
      .bind(new Date(Date.now() - 600_000).toISOString(), A.otherTaskId)
      .run();
    expect((await stored(A.otherTaskId)).tracked_seconds).toBe(0);
    await ok(`/api/tasks/${A.otherTaskId}/timer/stop`, { method: "POST", as: A.owner });
    expect((await stored(A.otherTaskId)).tracked_seconds).toBeGreaterThanOrEqual(600);
    expect(await drift()).toEqual([]);
  });

  it("count a forgotten timer that auto-stop ends", async () => {
    await ok("/api/settings", { method: "PATCH", as: member, body: { auto_stop_hours: 2 } });
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: member });
    await env.DB.prepare("UPDATE time_entries SET started_at = ? WHERE user_id = ? AND ended_at IS NULL")
      .bind(new Date(Date.now() - 5 * 3600_000).toISOString(), member.id)
      .run();
    const before = (await stored(A.taskId)).tracked_seconds;
    await ok("/api/timer/active", { as: member });
    expect((await stored(A.taskId)).tracked_seconds).toBe(before + 2 * 3600);
    expect(await drift()).toEqual([]);
  });

  it("follow a CSV import", async () => {
    const board = await ok(`/api/boards/${A.boardId}`, { as: A.owner });
    const csv = `date,board,task,duration_seconds\n2026-11-04,${board.board.name},Task ${A.marker},900\n`;
    await ok("/api/time-entries/import", { method: "POST", as: A.owner, body: { csv } });
    expect(await drift()).toEqual([]);
  });

  it("follow Pomodoros and survive moving a task to another board", async () => {
    await env.DB.prepare("INSERT INTO pomodoro_done (id, user_id, task_id, completed_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), A.owner.id, A.taskId, new Date().toISOString())
      .run();
    expect((await stored(A.taskId)).pomodoro_total).toBe(1);
    const other = await ok(`/api/boards/${A.otherBoardId}`, { as: A.owner });
    const before = await stored(A.taskId);
    await ok(`/api/tasks/${A.taskId}/move`, { method: "PATCH", as: A.owner, body: { column_id: other.board.columns[0].id, position: 0 } });
    expect(await stored(A.taskId)).toEqual(before);
    expect(await drift()).toEqual([]);
  });

  it("keep the member's hours on the task when the member is removed", async () => {
    const before = await stored(A.taskId);
    await ok(`/api/account/members/${member.id}`, { method: "DELETE", as: A.owner });
    expect(await stored(A.taskId)).toEqual(before);
    expect(await drift()).toEqual([]);
  });

  it("are what the board shows", async () => {
    const board = await ok(`/api/boards/${A.otherBoardId}`, { as: A.owner });
    const task = board.board.columns.flatMap((c: { tasks: { id: string }[] }) => c.tasks).find((t: { id: string }) => t.id === A.taskId);
    const s = await stored(A.taskId);
    expect(task).toMatchObject({ total_seconds: s.tracked_seconds, pomodoro_count: s.pomodoro_total });
  });

  it("go with a deleted task", async () => {
    expect((await api(`/api/tasks/${A.taskId}`, { method: "DELETE", as: A.owner })).status).toBe(200);
    expect(await drift()).toEqual([]);
  });
});

describe("a member who sees only their own hours", () => {
  it("gets a live sum of their own time, not the stored total", async () => {
    const B = await seedAccount("totals-own");
    const m = await addMember(B.owner, "own-totals@example.test", "member");
    await ok("/api/settings", { method: "PATCH", as: B.owner, body: { members_see_activity: false } });
    await ok(`/api/tasks/${B.taskId}/time-entries`, {
      method: "POST",
      as: m,
      body: { started_at: "2026-11-03T09:00:00.000Z", ended_at: "2026-11-03T09:20:00.000Z" },
    });
    const asMember = await ok(`/api/boards/${B.boardId}`, { as: m });
    const asOwner = await ok(`/api/boards/${B.boardId}`, { as: B.owner });
    const find = (b: { board: { columns: { tasks: { id: string; total_seconds: number }[] }[] } }) =>
      b.board.columns.flatMap((c) => c.tasks).find((t) => t.id === B.taskId)!;
    expect(find(asMember).total_seconds).toBe(1200);
    expect(find(asOwner).total_seconds).toBe(5400 + 1200);
    // The owner's Pomodoros stay out of the member's count too.
    await env.DB.prepare("INSERT INTO pomodoro_done (id, user_id, task_id, completed_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), B.owner.id, B.taskId, new Date().toISOString())
      .run();
    const again = await ok(`/api/boards/${B.boardId}`, { as: m });
    const ownerView = await ok(`/api/boards/${B.boardId}`, { as: B.owner });
    expect((find(again) as unknown as { pomodoro_count: number }).pomodoro_count).toBe(0);
    expect((find(ownerView) as unknown as { pomodoro_count: number }).pomodoro_count).toBe(1);
  });
});
