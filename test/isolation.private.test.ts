// Private boards (worker/permissions.ts: visibleBoards, "board:private"): only the
// account owner sees them, whatever role or client list anyone else has. Everything
// answers 404, lists and searches skip them, and making a board private ends the
// timers other people had running on it.
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openEntry } from "../worker/routes/timer.ts";
import {
  type AccountData,
  addMember,
  api,
  callTool,
  createApiKey,
  ok,
  seedAccount,
  seedAnthropicKey,
  type Session,
  snapshot,
} from "./helpers.ts";

let A: AccountData;
let columnId: string;
let subjects: [string, Session][];
let memberKey: string;
/** Texts that only the private board (client A) contains; the account's other board has the same marker. */
const secrets = (): string[] => [`Board ${A.marker}`, `Task ${A.marker}`, `Column ${A.marker}`, `Secret ${A.marker}`, `Step ${A.marker}`];

beforeAll(async () => {
  A = await seedAccount("private");
  const memberAll = await addMember(A.owner, "member-all-private@example.test", "member");
  const memberSel = await addMember(A.owner, "member-sel-private@example.test", "member", {
    scope: "selected",
    clientIds: [A.clientId],
  });
  const viewerAll = await addMember(A.owner, "viewer-all-private@example.test", "viewer", { scope: "all" });
  const viewerSel = await addMember(A.owner, "viewer-sel-private@example.test", "viewer", {
    scope: "selected",
    clientIds: [A.clientId],
  });
  subjects = [
    ["member (all clients)", memberAll],
    ["member (selected clients)", memberSel],
    ["viewer (all clients)", viewerAll],
    ["viewer (selected clients)", viewerSel],
  ];
  memberKey = await createApiKey(memberAll);
  columnId = A.columnId;
  // The member's own time on it, from before.
  await ok(`/api/tasks/${A.taskId}/time-entries`, {
    method: "POST",
    as: memberAll,
    body: { started_at: "2026-11-07T09:00:00.000Z", ended_at: "2026-11-07T10:00:00.000Z" },
  });
  expect((await ok("/api/time-entries?start=2026-11-07&end=2026-11-07", { as: memberAll })).entries).toHaveLength(1);
  // A.boardId (client A, with a task, a checklist item and time) becomes private.
  await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { private: true } });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in private-board tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("the owner", () => {
  it("still sees and edits the private board", async () => {
    const boards = await ok("/api/boards", { as: A.owner });
    const mine = boards.boards.find((b: { id: string }) => b.id === A.boardId);
    expect(mine.private).toBe(1);
    expect((await api(`/api/boards/${A.boardId}`, { as: A.owner })).status).toBe(200);
    await ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: A.owner, body: { title: `Task ${A.marker}` } });
  });

  it("sees it through MCP, flagged", async () => {
    const key = await createApiKey(A.owner);
    const r = await callTool(key, "list_boards", {});
    expect(r.text).toContain(A.boardId);
    expect(r.text).toMatch(/"private":\s*1/);
  });

  it("exports the flag with the account data", async () => {
    const data = await ok("/api/account/export", { as: A.owner });
    expect(data.boards.find((b: { id: string }) => b.id === A.boardId).private).toBe(1);
  });
});

describe.each([
  ["member (all clients)", 0],
  ["member (selected clients)", 1],
  ["viewer (all clients)", 2],
  ["viewer (selected clients)", 3],
])("%s and a private board", (_name, index) => {
  const who = () => subjects[index][1];

  it.each([
    ["the board", () => `/api/boards/${A.boardId}`],
    ["its task", () => `/api/tasks/${A.taskId}`],
    ["time entries of its task", () => `/api/tasks/${A.taskId}/time-entries`],
  ])("%s → 404", async (_l, path) => {
    expect((await api(path(), { as: who() })).status).toBe(404);
  });

  it("is not listed, searched or counted", async () => {
    const boards = await ok("/api/boards", { as: who() });
    expect(boards.boards.map((b: { id: string }) => b.id)).not.toContain(A.boardId);
    for (const path of [
      `/api/tasks/search?q=${encodeURIComponent("Task")}`,
      "/api/timesheet?start=2026-01-01&end=2026-12-31",
      "/api/timesheet/export?start=2026-01-01&end=2026-12-31",
      "/api/time-entries/export",
      "/api/time-entries?start=2026-11-01&end=2026-11-30",
    ]) {
      const r = await api(path, { as: who() });
      expect(r.status, `${path}: ${r.text}`).toBe(200);
      for (const t of [...secrets(), A.taskId, A.boardId]) expect(r.text, `${path} leaks ${t}`).not.toContain(t);
    }
  });

  it("has no private field to learn from in the own account export", async () => {
    const r = await ok("/api/account/export", { as: who() });
    for (const t of secrets()) expect(JSON.stringify(r)).not.toContain(t);
  });
});

type Write = [label: string, method: string, path: () => string, body?: () => unknown];

const writes: Write[] = [
  ["rename the board", "PATCH", () => `/api/boards/${A.boardId}`, () => ({ name: "x" })],
  ["add a column", "POST", () => "/api/columns", () => ({ board_id: A.boardId, name: "x" })],
  ["rename the column", "PATCH", () => `/api/columns/${columnId}`, () => ({ name: "x" })],
  ["add a task", "POST", () => "/api/tasks", () => ({ column_id: columnId, title: "x" })],
  ["edit the task", "PATCH", () => `/api/tasks/${A.taskId}`, () => ({ title: "x" })],
  ["move the task", "PATCH", () => `/api/tasks/${A.taskId}/move`, () => ({ column_id: columnId, position: 0 })],
  ["tick the checklist item", "PATCH", () => `/api/checklist/${A.checklistItemId}`, () => ({ done: true })],
  ["delete the task", "DELETE", () => `/api/tasks/${A.taskId}`],
  ["delete the column", "DELETE", () => `/api/columns/${columnId}`],
  ["reorder the columns", "PUT", () => `/api/boards/${A.boardId}/columns/order`, () => ({ column_ids: [columnId] })],
  ["add a checklist item", "POST", () => `/api/tasks/${A.taskId}/checklist`, () => ({ text: "x" })],
  ["delete the checklist item", "DELETE", () => `/api/checklist/${A.checklistItemId}`],
  ["move a visible task into the private column", "PATCH", () => `/api/tasks/${A.otherTaskId}/move`, () => ({ column_id: columnId, position: 0 })],
  ["start a timer", "POST", () => `/api/tasks/${A.taskId}/timer/start`],
  ["link a visible task to the private one", "POST", () => `/api/tasks/${A.otherTaskId}/links`, () => ({ task_id: A.taskId, relation_type: "related" })],
  ["unlink the private task", "DELETE", () => `/api/tasks/${A.otherTaskId}/links?task_id=${A.taskId}`],
  ["start Pomodoro", "POST", () => "/api/pomodoro/start", () => ({ task_id: A.taskId })],
  [
    "add a time entry",
    "POST",
    () => `/api/tasks/${A.taskId}/time-entries`,
    () => ({ started_at: "2026-11-08T09:00:00.000Z", ended_at: "2026-11-08T10:00:00.000Z" }),
  ],
];

describe.each([
  ["member (all clients)", 0],
  ["member (selected clients)", 1],
])("%s cannot write on a private board", (_name, index) => {
  it.each(writes)("%s → 404 and nothing changes", async (_label, method, path, body) => {
    const before = await snapshot(A.owner.id);
    const r = await api(path(), { method, as: subjects[index][1], body: body?.() });
    expect(r.status, r.text).toBe(404);
    expect(r.body?.error, "probe did not reach the handler").not.toBe("Not found");
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});

describe("through MCP", () => {
  it.each([
    ["get_board", "get_board", () => ({ board_id: A.boardId })],
    ["get_task", "get_task", () => ({ task_id: A.taskId })],
    ["create_task by column name", "create_task", () => ({ title: "x", board_id: A.boardId, column: `Column ${A.marker}` })],
    ["update_board", "update_board", () => ({ board_id: A.boardId, name: "x" })],
    ["link a visible task to a private one", "link_tasks", () => ({ from_task_id: A.otherTaskId, to_task_id: A.taskId, relation_type: "related" })],
    ["move a private task by column name", "move_task", () => ({ task_id: A.taskId, column: `Other column ${A.marker}` })],
    ["move a visible task into a private column by name", "move_task", () => ({ task_id: A.otherTaskId, column: `Column ${A.marker}` })],
  ] as const)("%s is not found", async (_label, tool, args) => {
    const r = await callTool(memberKey, tool, { ...args() });
    expect(r.rpcError, r.text).toBeUndefined();
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toMatch(/not found/i);
  });

  it("list_boards and search_tasks skip it", async () => {
    for (const [tool, args] of [
      ["list_boards", {}],
      ["search_tasks", { query: "Task" }],
      ["get_timesheet", { start: "2026-01-01", end: "2026-12-31" }],
    ] as const) {
      const r = await callTool(memberKey, tool, { ...args });
      expect(r.isError, r.text).toBe(false);
      expect(r.text).not.toContain(A.boardId);
      for (const t of secrets()) expect(r.text).not.toContain(t);
    }
  });
});

describe("only the owner decides what is private", () => {
  it("a member cannot make a board private, or private on create", async () => {
    const member = subjects[0][1];
    const before = await snapshot(A.owner.id);
    expect((await api(`/api/boards/${A.otherBoardId}`, { method: "PATCH", as: member, body: { private: true } })).status).toBe(403);
    expect((await api("/api/boards", { method: "POST", as: member, body: { name: "x", private: true } })).status).toBe(403);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it("a member cannot make the private board shared again either (it is not theirs to see)", async () => {
    const r = await api(`/api/boards/${A.boardId}`, { method: "PATCH", as: subjects[0][1], body: { private: false } });
    expect(r.status).toBe(404);
    const owner = await ok("/api/boards", { as: A.owner });
    expect(owner.boards.find((b: { id: string }) => b.id === A.boardId).private).toBe(1);
  });

  it("private must be true or false", async () => {
    expect((await api(`/api/boards/${A.otherBoardId}`, { method: "PATCH", as: A.owner, body: { private: "yes" } })).status).toBe(400);
  });

  it("the owner can create a private board", async () => {
    const r = await ok("/api/boards", { method: "POST", as: A.owner, body: { name: "mine", private: true } });
    expect(r.board.private).toBe(1);
    const member = await ok("/api/boards", { as: subjects[0][1] });
    expect(member.boards.map((b: { id: string }) => b.id)).not.toContain(r.board.id);
  });
});

describe("making a board private ends other people's timers on it", () => {
  it("stops the timer and the Pomodoro session, keeps the time", async () => {
    const T = await seedAccount("private-timer");
    const m = await addMember(T.owner, "member-private-timer@example.test", "member");
    await ok(`/api/tasks/${T.taskId}/timer/start`, { method: "POST", as: m });
    await env.DB.prepare(
      "INSERT INTO pomodoro_sessions (user_id, task_id, phase, status, remaining_ms, cycle) VALUES (?, ?, 'short_break', 'waiting', 300000, 1) ON CONFLICT(user_id) DO NOTHING",
    )
      .bind(m.id, T.taskId)
      .run();
    expect((await ok("/api/timer/active", { as: m })).active).not.toBeNull();

    await ok(`/api/boards/${T.boardId}`, { method: "PATCH", as: T.owner, body: { private: true } });

    expect((await ok("/api/timer/active", { as: m })).active).toBeNull();
    const open = await env.DB.prepare("SELECT COUNT(*) n FROM time_entries WHERE user_id = ? AND ended_at IS NULL")
      .bind(m.id)
      .first<{ n: number }>();
    expect(open?.n).toBe(0);
    const kept = await env.DB.prepare("SELECT COUNT(*) n FROM time_entries WHERE user_id = ?").bind(m.id).first<{ n: number }>();
    expect(kept?.n).toBe(1);
    const sessions = await env.DB.prepare("SELECT COUNT(*) n FROM pomodoro_sessions WHERE user_id = ?").bind(m.id).first<{ n: number }>();
    expect(sessions?.n).toBe(0);
  });

  it("shared again, the board is visible again", async () => {
    const T = await seedAccount("private-back");
    const m = await addMember(T.owner, "member-private-back@example.test", "member");
    await ok(`/api/boards/${T.boardId}`, { method: "PATCH", as: T.owner, body: { private: true } });
    expect((await api(`/api/boards/${T.boardId}`, { as: m })).status).toBe(404);
    await ok(`/api/boards/${T.boardId}`, { method: "PATCH", as: T.owner, body: { private: false } });
    expect((await api(`/api/boards/${T.boardId}`, { as: m })).status).toBe(200);
  });

  it("a stale Pomodoro session on a private board is never shown", async () => {
    const T = await seedAccount("private-pomo");
    const m = await addMember(T.owner, "member-private-pomo@example.test", "member");
    await env.DB.prepare(
      "INSERT INTO pomodoro_sessions (user_id, task_id, phase, status, remaining_ms, cycle) VALUES (?, ?, 'short_break', 'waiting', 300000, 1)",
    )
      .bind(m.id, T.taskId)
      .run();
    // Flipped straight in the database, as a race would: the guard on read must hold.
    await env.DB.prepare("UPDATE boards SET private = 1 WHERE id = ?").bind(T.boardId).run();
    const r = await ok("/api/pomodoro", { as: m });
    expect(JSON.stringify(r)).not.toContain(T.marker);
    expect(r.session ?? null).toBeNull();
  });
});

describe("what is counted and what is written about a private board", () => {
  it("the clients list does not count a private board for members and viewers", async () => {
    const owner = await ok("/api/clients", { as: A.owner });
    expect(owner.clients.find((c: { id: string }) => c.id === A.clientId).board_count).toBe(1);
    for (const [name, who] of subjects) {
      const r = await ok("/api/clients", { as: who });
      const c = r.clients.find((x: { id: string }) => x.id === A.clientId);
      if (c) expect(c.board_count, name).toBe(0);
    }
    const key = await createApiKey(subjects[0][1]);
    const viaMcp = await callTool(key, "list_clients", {});
    expect(viaMcp.text).toMatch(/"board_count":\s*0/);
  });

  it("voice notes: a member sees only their own, the owner sees all", async () => {
    const member = subjects[0][1];
    // A note the owner wrote (the seeded one has no author: the owner's) and one the member wrote.
    const mine = await ok("/api/voice-notes", { method: "POST", as: member, body: { transcript: `member note ${A.marker}` } });
    const ownerNote = await ok("/api/voice-notes", { method: "POST", as: A.owner, body: { transcript: `owner note ${A.marker}` } });

    const memberList = await ok("/api/voice-notes", { as: member });
    const memberIds = memberList.notes.map((n: { id: string }) => n.id);
    expect(memberIds).toContain(mine.note.id);
    expect(memberIds).not.toContain(ownerNote.note.id);
    expect(memberIds).not.toContain(A.voiceNoteId);
    expect(JSON.stringify(memberList)).not.toContain(`Voice ${A.marker}`);
    expect(JSON.stringify(memberList)).not.toContain(`owner note ${A.marker}`);

    const ownerIds = (await ok("/api/voice-notes", { as: A.owner })).notes.map((n: { id: string }) => n.id);
    expect(ownerIds).toEqual(expect.arrayContaining([mine.note.id, ownerNote.note.id, A.voiceNoteId]));

    await seedAnthropicKey(A.owner.id); // so structure reaches the note lookup (fetch is blocked anyway)
    for (const id of [ownerNote.note.id, A.voiceNoteId]) {
      const before = await snapshot(A.owner.id);
      expect((await api(`/api/voice-notes/${id}/discard`, { method: "POST", as: member })).status).toBe(404);
      expect((await api(`/api/voice-notes/${id}/structure`, { method: "POST", as: member, body: { board_id: A.otherBoardId } })).status).toBe(404);
      expect(await snapshot(A.owner.id)).toEqual(before);
    }
  });

  it("a timer cannot slip onto a board that turned private between the check and the insert", async () => {
    const T = await seedAccount("private-race");
    const m = await addMember(T.owner, "member-private-race@example.test", "member");
    // The visibility check of the route already passed; the board flips before the insert.
    await env.DB.prepare("UPDATE boards SET private = 1 WHERE id = ?").bind(T.boardId).run();
    await expect(openEntry(env, m.id, T.taskId, new Date().toISOString())).rejects.toMatchObject({ status: 404 });
    const open = await env.DB.prepare("SELECT COUNT(*) n FROM time_entries WHERE user_id = ?").bind(m.id).first<{ n: number }>();
    expect(open?.n).toBe(0);
    // The owner is unaffected.
    const owned = await openEntry(env, T.owner.id, T.taskId, new Date().toISOString());
    expect(owned.entry.task_id).toBe(T.taskId);
  });
});
