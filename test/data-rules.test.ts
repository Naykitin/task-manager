// Rules from the second audit (decided 2026-12-05):
// - a member cannot delete a task or column carrying other people's hours;
// - while the owner hides colleagues' activity, a member's hour figures are their own;
// - only the owner moves tracked hours to another client (board client, cross-client move);
// - imported entries keep the client's rate as a snapshot;
// - the owner's export has the owner's own credentials and AI activity only.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { addMember, api, createApiKey, callTool, ok, seedAccount, type Session } from "./helpers.ts";

const entry = (as: Session, taskId: string, day: string) =>
  ok(`/api/tasks/${taskId}/time-entries`, {
    method: "POST",
    as,
    body: { started_at: `${day}T09:00:00.000Z`, ended_at: `${day}T10:00:00.000Z` },
  });

describe("deleting other people's hours", () => {
  it("a member cannot delete a task or column with someone else's time; the owner can", async () => {
    const A = await seedAccount("rules-delete");
    const member = await addMember(A.owner, "rules-delete-member@example.test", "member");
    // A.taskId carries the owner's seeded entry.
    expect((await api(`/api/tasks/${A.taskId}`, { method: "DELETE", as: member })).status).toBe(403);
    expect((await api(`/api/columns/${A.columnId}`, { method: "DELETE", as: member })).status).toBe(403);
    const key = await createApiKey(member);
    expect((await callTool(key, "delete_task", { task_id: A.taskId })).isError).toBe(true);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM time_entries WHERE task_id = ?").bind(A.taskId).first<{ n: number }>();
    expect(n?.n).toBeGreaterThan(0);

    // Their own task with only their own time: fine.
    const own = (await ok("/api/tasks", { method: "POST", as: member, body: { column_id: A.columnId, title: "Mine" } })).task.id;
    await entry(member, own, "2026-11-12");
    expect((await api(`/api/tasks/${own}`, { method: "DELETE", as: member })).status).toBe(200);
    // The owner may delete anyone's.
    expect((await api(`/api/tasks/${A.taskId}`, { method: "DELETE", as: A.owner })).status).toBe(200);
  });
});

describe("own hours only while colleagues' activity is hidden", () => {
  it("a member's timesheet, report and task totals count only their own time", async () => {
    const A = await seedAccount("rules-own-hours");
    const member = await addMember(A.owner, "rules-own-member@example.test", "member");
    await entry(member, A.taskId, "2026-11-02"); // the owner has 1.5 h on that day too (seed)
    await ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_activity: false } });

    const ts = await ok("/api/timesheet?start=2026-11-01&end=2026-11-30", { as: member });
    expect(ts.total_seconds).toBe(3600);
    const rep = await ok("/api/reports?start=2026-11-01&end=2026-11-30", { as: member });
    expect(rep.totals.seconds).toBe(3600);
    const board = await ok(`/api/boards/${A.boardId}`, { as: member });
    const task = board.board.columns.flatMap((c: { tasks: { id: string; total_seconds: number }[] }) => c.tasks).find((t: { id: string }) => t.id === A.taskId);
    expect(task.total_seconds).toBe(3600);

    // Switched back on: the account's figures again.
    await ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_activity: true } });
    const all = await ok("/api/timesheet?start=2026-11-01&end=2026-11-30", { as: member });
    expect(all.total_seconds).toBeGreaterThan(3600);
  });
});

describe("moving tracked hours to another client", () => {
  it("only the owner changes the client of a board with time, or moves a timed task across clients", async () => {
    const A = await seedAccount("rules-client");
    const member = await addMember(A.owner, "rules-client-member@example.test", "member");
    // A.boardId (client A) has tracked time; A.otherClientId is another client.
    expect((await api(`/api/boards/${A.boardId}`, { method: "PATCH", as: member, body: { client_id: A.otherClientId } })).status).toBe(403);
    const otherCol = (await ok(`/api/boards/${A.otherBoardId}`, { as: A.owner })).board.columns[0].id;
    expect((await api(`/api/tasks/${A.taskId}/move`, { method: "PATCH", as: member, body: { column_id: otherCol } })).status).toBe(403);
    // Since the third audit, a board without time too: its client's viewers would read it.
    const fresh = (await ok("/api/boards", { method: "POST", as: A.owner, body: { name: "No time yet", client_id: A.clientId } })).board.id;
    expect((await api(`/api/boards/${fresh}`, { method: "PATCH", as: member, body: { client_id: A.otherClientId } })).status).toBe(403);
    // Keeping the same client is no change.
    expect((await api(`/api/boards/${fresh}`, { method: "PATCH", as: member, body: { client_id: A.clientId, name: "Renamed" } })).status).toBe(200);
    // The owner may.
    expect((await api(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { client_id: A.otherClientId } })).status).toBe(200);
  });

  it("imported entries keep the client's rate as a snapshot", async () => {
    const A = await seedAccount("rules-import-rate");
    const board = (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board;
    const csv = `date,board,task,duration_seconds\n2026-11-20,${board.name},Imported task,3600\n`;
    await ok("/api/time-entries/import", { method: "POST", as: A.owner, body: { csv } });
    const row = await env.DB.prepare(
      `SELECT te.rate_minor, te.currency FROM time_entries te JOIN tasks t ON t.id = te.task_id WHERE t.title = 'Imported task'`,
    ).first<{ rate_minor: number | null; currency: string | null }>();
    expect(row).toEqual({ rate_minor: 5000, currency: "EUR" });
  });
});

describe("the owner's export", () => {
  it("has the owner's own keys and AI activity, not the members'", async () => {
    const A = await seedAccount("rules-export");
    const member = await addMember(A.owner, "rules-export-member@example.test", "member");
    const key = await createApiKey(member);
    await callTool(key, "list_boards", {});
    await new Promise((r) => setTimeout(r, 100));
    const exported = await ok("/api/account/export", { as: A.owner });
    const data = exported.data ?? exported;
    expect(JSON.stringify(data.api_keys)).not.toContain(member.id);
    expect(data.mcp_activity).toEqual([]);
  });
});
