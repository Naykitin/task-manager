// The two reads the phone app needs: one task by id, and a login's own entries in a period.
import { beforeAll, describe, expect, it } from "vitest";
import { type AccountData, addMember, api, ok, seedAccount, type Session } from "./helpers.ts";

let A: AccountData;
let member: Session;
let own: string;

beforeAll(async () => {
  A = await seedAccount("reads");
  member = await addMember(A.owner, "member-reads@example.test", "member");
  const e = await ok(`/api/tasks/${A.taskId}/time-entries`, {
    method: "POST",
    as: member,
    body: { started_at: "2026-11-04T23:30:00.000Z", ended_at: "2026-11-05T00:30:00.000Z" },
  });
  own = e.entry.id;
});

const entries = (who: Session, query: string) =>
  ok(`/api/time-entries?${query}`, { as: who }).then((r) => r.entries as { id: string; user_id: string }[]);

describe("GET /api/tasks/:id", () => {
  it("answers the task as the board shows it, with its board and columns", async () => {
    const board = (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board;
    const shown = board.columns.flatMap((c: { tasks: { id: string }[] }) => c.tasks).find((t: { id: string }) => t.id === A.taskId);
    const r = await ok(`/api/tasks/${A.taskId}`, { as: A.owner });
    for (const k of ["title", "description", "column_id", "total_seconds", "checklist", "links", "assignee_id"]) expect(r.task[k], k).toEqual(shown[k]);
    expect(r.board).toEqual({ id: A.boardId, name: board.name, client_id: A.clientId });
    expect(r.columns).toEqual(board.columns.map((c: { id: string; name: string }) => ({ id: c.id, name: c.name })));
  });
});

describe("GET /api/time-entries", () => {
  it("lists only the caller's own entries, for the owner too", async () => {
    expect((await entries(member, "start=2026-11-01&end=2026-11-30")).map((e) => e.id)).toEqual([own]);
    const owners = await entries(A.owner, "start=2026-11-01&end=2026-11-30");
    expect(owners.length).toBeGreaterThan(0);
    expect(new Set(owners.map((e) => e.user_id))).toEqual(new Set([A.owner.id]));
  });

  it("puts an entry on the day it started in the caller's time zone", async () => {
    expect(await entries(member, "start=2026-11-05&end=2026-11-05")).toEqual([]);
    expect((await entries(member, "start=2026-11-05&end=2026-11-05&tzOffset=60")).map((e) => e.id)).toEqual([own]);
  });

  it("leaves out time on a client taken from the member's list", async () => {
    const access = (body: object) => ok(`/api/account/members/${member.id}`, { method: "PATCH", as: A.owner, body });
    await access({ viewer_scope: "selected", client_ids: [] });
    expect(await entries(member, "start=2026-11-01&end=2026-11-30")).toEqual([]);
    await access({ viewer_scope: "all" });
    expect(await entries(member, "start=2026-11-01&end=2026-11-30")).toHaveLength(1);
  });

  it("leaves a running timer out", async () => {
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: member });
    const today = new Date().toISOString().slice(0, 10);
    expect(await entries(member, `start=${today}&end=${today}`)).toEqual([]);
  });

  it.each(["start=2026-01-01&end=2026-12-31", "start=2026-11-02&end=2026-11-01", ""])("refuses the period '%s'", async (q) => {
    expect((await api(`/api/time-entries?${q}`, { as: member })).status).toBe(400);
  });
});
