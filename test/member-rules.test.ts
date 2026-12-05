// Member rules and races from the third audit (2026-12-05).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { boardInScope, taskInScope } from "../worker/lib/scope.ts";
import { addMember, api, ok, seedAccount } from "./helpers.ts";

describe("moving work to another client", () => {
  it("only the owner does it, even with no time tracked", async () => {
    const A = await seedAccount("rules3-client");
    const member = await addMember(A.owner, "rules3-client-member@example.test", "member");
    const task = (await ok("/api/tasks", { method: "POST", as: member, body: { column_id: A.columnId, title: "No time" } })).task.id;
    const otherCol = (await ok(`/api/boards/${A.otherBoardId}`, { as: A.owner })).board.columns[0].id;
    const res = await api(`/api/tasks/${task}/move`, { method: "PATCH", as: member, body: { column_id: otherCol } });
    expect(res.status).toBe(403);
    // Within the same board it still moves.
    const res2 = await api(`/api/tasks/${task}/move`, { method: "PATCH", as: member, body: { column_id: A.columnId } });
    expect(res2.status).toBe(200);
    expect((await api(`/api/tasks/${task}/move`, { method: "PATCH", as: A.owner, body: { column_id: otherCol } })).status).toBe(200);
  });
});

describe("a member re-sending the board's current client", () => {
  it("changes nothing and is not an error", async () => {
    const A = await seedAccount("rules3-same-client");
    const member = await addMember(A.owner, "rules3-same-client-member@example.test", "member");
    const res = await api(`/api/boards/${A.boardId}`, { method: "PATCH", as: member, body: { client_id: A.clientId } });
    expect(res.status).toBe(200);
    expect(res.body.board.client_id).toBe(A.clientId);
  });
});

describe("a refusal while colleagues' activity is hidden", () => {
  it("does not say that someone else tracked time there", async () => {
    const A = await seedAccount("rules3-message");
    const member = await addMember(A.owner, "rules3-message-member@example.test", "member");
    await ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_activity: false } });
    const t = await api(`/api/tasks/${A.taskId}`, { method: "DELETE", as: member });
    const c = await api(`/api/columns/${A.columnId}`, { method: "DELETE", as: member });
    expect([t.status, c.status]).toEqual([403, 403]);
    expect(t.text + c.text).not.toMatch(/tracked|other people/i);
  });
});

describe("a member demoted to viewer while starting a timer", () => {
  it("is not left with a timer they cannot stop", async () => {
    const A = await seedAccount("rules3-demote");
    const member = await addMember(A.owner, "rules3-demote-member@example.test", "member");
    // The demotion lands right after the entry is written.
    await env.DB.prepare(
      `CREATE TRIGGER race_demote AFTER INSERT ON time_entries WHEN NEW.ended_at IS NULL BEGIN
         UPDATE users SET role = 'viewer', viewer_scope = 'all' WHERE id = NEW.user_id AND account_id IS NOT NULL;
       END`,
    ).run();
    try {
      await api(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: member });
    } finally {
      await env.DB.prepare("DROP TRIGGER race_demote").run();
    }
    const open = await env.DB.prepare("SELECT COUNT(*) n FROM time_entries WHERE user_id = ? AND ended_at IS NULL").bind(member.id).first<{ n: number }>();
    expect(open?.n).toBe(0);
  });

  it("a viewer's leftover timer is stopped by the scope clean-up", async () => {
    const A = await seedAccount("rules3-viewer-timer");
    const viewer = await addMember(A.owner, "rules3-viewer-timer@example.test", "viewer", { scope: "all" });
    await env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at) VALUES ('leftover', ?, ?, ?)")
      .bind(A.taskId, viewer.id, new Date(Date.now() - 60_000).toISOString())
      .run();
    await ok(`/api/account/members/${viewer.id}`, { method: "PATCH", as: A.owner, body: { viewer_scope: "all" } });
    const row = await env.DB.prepare("SELECT ended_at FROM time_entries WHERE id = 'leftover'").first<{ ended_at: string | null }>();
    expect(row?.ended_at).not.toBeNull();
  });
});

describe("the scope helpers", () => {
  it("never answer yes for another account's board, owner or not", async () => {
    const A = await seedAccount("rules3-scope-a");
    const B = await seedAccount("rules3-scope-b");
    expect(await boardInScope(env as never, A.owner.id, A.boardId)).toBe(true);
    expect(await boardInScope(env as never, A.owner.id, B.boardId)).toBe(false);
    expect(await taskInScope(env as never, A.owner.id, B.taskId)).toBe(false);
  });
});

describe("the checklist cap", () => {
  it("holds against parallel requests", async () => {
    const A = await seedAccount("rules3-checklist");
    const have = (await env.DB.prepare("SELECT COUNT(*) n FROM task_checklist_items WHERE task_id = ?").bind(A.taskId).first<{ n: number }>())!.n;
    await ok(`/api/tasks/${A.taskId}/checklist`, { method: "POST", as: A.owner, body: { items: Array.from({ length: 98 - have }, (_, i) => `s${i}`) } });
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => api(`/api/tasks/${A.taskId}/checklist`, { method: "POST", as: A.owner, body: { items: [`a${i}`, `b${i}`] } })),
    );
    const n = (await env.DB.prepare("SELECT COUNT(*) n FROM task_checklist_items WHERE task_id = ?").bind(A.taskId).first<{ n: number }>())!.n;
    expect(n).toBeLessThanOrEqual(100);
  });
});
