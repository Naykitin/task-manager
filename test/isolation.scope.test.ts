// A member limited to some clients (worker/permissions.ts: isNarrowed). They see
// and change only the boards of their clients: everything else answers 404 and
// changes nothing, exactly as for a "selected" viewer, but they can still work.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import {
  type AccountData,
  addMember,
  api,
  callTool,
  createApiKey,
  ok,
  seedAccount,
  type Session,
  snapshot,
} from "./helpers.ts";

let A: AccountData;
let mem: Session;
let otherColumnId: string;
let otherChecklistItemId: string;

beforeAll(async () => {
  A = await seedAccount("scope");
  mem = await addMember(A.owner, "member-scope@example.test", "member", {
    scope: "selected",
    clientIds: [A.clientId],
  });
  const other = await ok(`/api/boards/${A.otherBoardId}`, { as: A.owner });
  otherColumnId = other.board.columns[0].id;
  const item = await ok(`/api/tasks/${A.otherTaskId}/checklist`, {
    method: "POST",
    as: A.owner,
    body: { text: "hidden step" },
  });
  otherChecklistItemId = item.items[0].id;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in scope tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("member limited to one client: reads", () => {
  it("knows its own scope", async () => {
    const me = await ok("/api/auth/me", { as: mem });
    expect(me.user.role).toBe("member");
    expect(me.user.viewer_scope).toBe("selected");
    expect(me.user.client_ids).toEqual([A.clientId]);
  });

  it("lists only the boards and clients of its client", async () => {
    const boards = await ok("/api/boards", { as: mem });
    expect(boards.boards.map((b: { id: string }) => b.id)).toEqual([A.boardId]);
    const clients = await ok("/api/clients", { as: mem });
    expect(clients.clients.map((c: { id: string }) => c.id)).toEqual([A.clientId]);
  });

  it("reads the visible board and works on it", async () => {
    expect((await api(`/api/boards/${A.boardId}`, { as: mem })).status).toBe(200);
    await ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: mem, body: { title: `Task ${A.marker} by member` } });
    await ok("/api/tasks", { method: "POST", as: mem, body: { column_id: A.columnId, title: "new one" } });
    await ok(`/api/tasks/${A.taskId}/time-entries`, {
      method: "POST",
      as: mem,
      body: { started_at: "2026-11-06T09:00:00.000Z", ended_at: "2026-11-06T10:00:00.000Z" },
    });
  });

  it.each([
    ["board of another client", () => `/api/boards/${A.otherBoardId}`],
    ["board without a client", () => `/api/boards/${A.defaultBoardId}`],
    ["a hidden task", () => `/api/tasks/${A.otherTaskId}`],
    ["time entries of a hidden task", () => `/api/tasks/${A.otherTaskId}/time-entries`],
  ])("%s → 404", async (_l, path) => {
    expect((await api(path(), { as: mem })).status).toBe(404);
  });

  it.each([
    ["task search", () => `/api/tasks/search?q=${encodeURIComponent("Other task")}`],
    ["timesheet", () => "/api/timesheet?start=2026-01-01&end=2026-12-31"],
    ["timesheet CSV", () => "/api/timesheet/export?start=2026-01-01&end=2026-12-31"],
    ["time CSV backup", () => "/api/time-entries/export"],
    ["boards list", () => "/api/boards"],
    ["clients list", () => "/api/clients"],
  ])("%s does not reveal other clients' work", async (_l, path) => {
    const r = await api(path(), { as: mem });
    expect(r.status, r.text).toBe(200);
    for (const s of ["Other task", "Other board", "Other client", "Other column"]) {
      expect(r.text).not.toContain(s);
    }
  });
});

type Write = [label: string, method: string, path: () => string, body?: () => unknown];

/** Every content write, aimed at things the member cannot see. */
const hiddenWrites: Write[] = [
  ["link a visible task to a hidden one", "POST", () => `/api/tasks/${A.taskId}/links`, () => ({ task_id: A.otherTaskId, relation_type: "related" })],
  ["link a hidden task", "POST", () => `/api/tasks/${A.otherTaskId}/links`, () => ({ task_id: A.taskId, relation_type: "blocks" })],
  ["unlink a hidden task", "DELETE", () => `/api/tasks/${A.taskId}/links?task_id=${A.otherTaskId}`],
  ["rename hidden board", "PATCH", () => `/api/boards/${A.otherBoardId}`, () => ({ name: "x" })],
  ["reorder hidden columns", "PUT", () => `/api/boards/${A.otherBoardId}/columns/order`, () => ({ column_ids: [otherColumnId] })],
  ["add column to hidden board", "POST", () => "/api/columns", () => ({ board_id: A.otherBoardId, name: "x" })],
  ["rename hidden column", "PATCH", () => `/api/columns/${otherColumnId}`, () => ({ name: "x" })],
  ["delete hidden column", "DELETE", () => `/api/columns/${otherColumnId}`],
  ["add task to hidden column", "POST", () => "/api/tasks", () => ({ column_id: otherColumnId, title: "x" })],
  ["edit hidden task", "PATCH", () => `/api/tasks/${A.otherTaskId}`, () => ({ title: "x" })],
  ["move hidden task", "PATCH", () => `/api/tasks/${A.otherTaskId}/move`, () => ({ column_id: A.columnId, position: 0 })],
  ["move own task into a hidden column", "PATCH", () => `/api/tasks/${A.taskId}/move`, () => ({ column_id: otherColumnId, position: 0 })],
  ["delete hidden task", "DELETE", () => `/api/tasks/${A.otherTaskId}`],
  ["checklist on hidden task", "POST", () => `/api/tasks/${A.otherTaskId}/checklist`, () => ({ text: "x" })],
  ["tick hidden checklist item", "PATCH", () => `/api/checklist/${otherChecklistItemId}`, () => ({ done: true })],
  ["delete hidden checklist item", "DELETE", () => `/api/checklist/${otherChecklistItemId}`],
  ["start timer on hidden task", "POST", () => `/api/tasks/${A.otherTaskId}/timer/start`],
  [
    "add time entry to hidden task",
    "POST",
    () => `/api/tasks/${A.otherTaskId}/time-entries`,
    () => ({ started_at: "2026-11-07T09:00:00.000Z", ended_at: "2026-11-07T10:00:00.000Z" }),
  ],
  ["start Pomodoro on hidden task", "POST", () => "/api/pomodoro/start", () => ({ task_id: A.otherTaskId })],
];

describe("member limited to one client: writes on hidden things", () => {
  it.each(hiddenWrites)("%s → 404 and nothing changes", async (_label, method, path, body) => {
    const before = await snapshot(A.owner.id);
    const r = await api(path(), { method, as: mem, body: body?.() });
    expect(r.status, r.text).toBe(404);
    expect(r.body?.error, "probe did not reach the handler").not.toBe("Not found");
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});

describe("member limited to one client: boards need one of its clients", () => {
  it("cannot create a board without a client (it would vanish from its own view)", async () => {
    const before = await snapshot(A.owner.id);
    const r = await api("/api/boards", { method: "POST", as: mem, body: { name: "no client" } });
    expect(r.status, r.text).toBe(400);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it("cannot create a board under a client it does not see (404)", async () => {
    const before = await snapshot(A.owner.id);
    const r = await api("/api/boards", { method: "POST", as: mem, body: { name: "x", client_id: A.otherClientId } });
    expect(r.status, r.text).toBe(404);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it("creates a board under its own client and sees it", async () => {
    const r = await ok("/api/boards", { method: "POST", as: mem, body: { name: "mine", client_id: A.clientId } });
    const boards = await ok("/api/boards", { as: mem });
    expect(boards.boards.map((b: { id: string }) => b.id)).toContain(r.board.id);
  });

  it("cannot detach a board from its client, nor move it to a hidden one", async () => {
    const before = await snapshot(A.owner.id);
    expect((await api(`/api/boards/${A.boardId}`, { method: "PATCH", as: mem, body: { client_id: null } })).status).toBe(400);
    expect(
      (await api(`/api/boards/${A.boardId}`, { method: "PATCH", as: mem, body: { client_id: A.otherClientId } })).status,
    ).toBe(404);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});

describe("member limited to one client: time CSV import", () => {
  const csv = (board: string) =>
    `date,board,task,duration_seconds\n2026-11-02,${board},a task,3600\n`;

  it("never creates a board, nor matches a hidden one", async () => {
    const before = await snapshot(A.owner.id);
    for (const name of ["Brand new board", `Other board ${A.marker}`]) {
      const r = await ok("/api/time-entries/import", { method: "POST", as: mem, body: { csv: csv(name) } });
      expect(r.imported).toBe(0);
      expect(r.created_boards).toBe(0);
      expect(r.invalid).toBe(1);
    }
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it("imports into a visible board", async () => {
    const r = await ok("/api/time-entries/import", {
      method: "POST",
      as: mem,
      body: { csv: csv(`Board ${A.marker}`), dry_run: true },
    });
    expect(r.imported).toBe(1);
    expect(r.invalid).toBe(0);
  });
});

describe("narrowing a member stops what they can no longer see", () => {
  it("a timer on a board that leaves the list is stopped", async () => {
    const T = await seedAccount("scope-timer");
    const m = await addMember(T.owner, "member-scope-timer@example.test", "member");
    await ok(`/api/tasks/${T.otherTaskId}/timer/start`, { method: "POST", as: m });
    expect((await ok("/api/timer/active", { as: m })).active).not.toBeNull();

    // Still visible: the timer keeps running.
    const mem2 = await ok(`/api/account/members`, { as: T.owner });
    const id = mem2.members[0].id;
    await ok(`/api/account/members/${id}`, {
      method: "PATCH",
      as: T.owner,
      body: { viewer_scope: "selected", client_ids: [T.otherClientId] },
    });
    expect((await ok("/api/timer/active", { as: m })).active).not.toBeNull();

    // Now the board's client is no longer theirs.
    await ok(`/api/account/members/${id}`, {
      method: "PATCH",
      as: T.owner,
      body: { viewer_scope: "selected", client_ids: [T.clientId] },
    });
    expect((await ok("/api/timer/active", { as: m })).active).toBeNull();
  });

  it("moving a board to another client stops their timer on it", async () => {
    const T = await seedAccount("scope-board");
    const m = await addMember(T.owner, "member-scope-board@example.test", "member", {
      scope: "selected",
      clientIds: [T.clientId],
    });
    await ok(`/api/tasks/${T.taskId}/timer/start`, { method: "POST", as: m });
    expect((await ok("/api/timer/active", { as: m })).active).not.toBeNull();
    await ok(`/api/boards/${T.boardId}`, { method: "PATCH", as: T.owner, body: { client_id: T.otherClientId } });
    expect((await ok("/api/timer/active", { as: m })).active).toBeNull();
    expect((await api(`/api/boards/${T.boardId}`, { as: m })).status).toBe(404);
  });

  it("deleting their client stops their timer too", async () => {
    const T = await seedAccount("scope-client");
    const m = await addMember(T.owner, "member-scope-client@example.test", "member", {
      scope: "selected",
      clientIds: [T.clientId],
    });
    await ok(`/api/tasks/${T.taskId}/timer/start`, { method: "POST", as: m });
    await ok(`/api/clients/${T.clientId}`, { method: "DELETE", as: T.owner });
    expect((await ok("/api/timer/active", { as: m })).active).toBeNull();
  });
});

describe("the scope of a member is managed by the owner", () => {
  it("a member defaults to all clients and the list round-trips", async () => {
    const T = await seedAccount("scope-members");
    await addMember(T.owner, "member-default@example.test", "member");
    await addMember(T.owner, "member-narrow@example.test", "member", { scope: "selected", clientIds: [T.clientId] });
    const { members } = await ok("/api/account/members", { as: T.owner });
    const byEmail = (e: string) => members.find((x: { email: string }) => x.email === e);
    expect(byEmail("member-default@example.test")).toMatchObject({ role: "member", viewer_scope: "all", client_ids: [] });
    expect(byEmail("member-narrow@example.test")).toMatchObject({
      role: "member",
      viewer_scope: "selected",
      client_ids: [T.clientId],
    });
  });

  it("switching a member back to all clients shows everything again", async () => {
    const T = await seedAccount("scope-back");
    const m = await addMember(T.owner, "member-back@example.test", "member", { scope: "selected", clientIds: [T.clientId] });
    expect((await api(`/api/boards/${T.otherBoardId}`, { as: m })).status).toBe(404);
    const { members } = await ok("/api/account/members", { as: T.owner });
    await ok(`/api/account/members/${members[0].id}`, { method: "PATCH", as: T.owner, body: { viewer_scope: "all" } });
    expect((await api(`/api/boards/${T.otherBoardId}`, { as: m })).status).toBe(200);
  });

  it("a member cannot change anyone's scope", async () => {
    const r = await api("/api/account/members", { as: mem });
    expect(r.status).toBe(403);
  });

  it("refuses a client that is not in the account", async () => {
    const T = await seedAccount("scope-foreign");
    const r = await api("/api/account/members", {
      method: "POST",
      as: T.owner,
      body: { email: "member-foreign@example.test", password: "correct horse battery staple", role: "member", viewer_scope: "selected", client_ids: [A.clientId] },
    });
    expect(r.status, r.text).toBe(404);
  });
});

// ---- Gaps found by the security review ---------------------------------------

describe("limited member: links, voice, Pomodoro and moved tasks", () => {
  it("a task response never shows the title of a linked task on a hidden board", async () => {
    const T = await seedAccount("scope-links");
    const m = await addMember(T.owner, "member-scope-links@example.test", "member", {
      scope: "selected",
      clientIds: [T.clientId],
    });
    const ownerKey = await createApiKey(T.owner);
    const link = await callTool(ownerKey, "link_tasks", {
      from_task_id: T.taskId,
      to_task_id: T.otherTaskId,
      relation_type: "related",
    });
    expect(link.isError, link.text).toBe(false);
    const col = await ok(`/api/boards/${T.boardId}`, { as: T.owner });
    const hiddenTitle = `Other task ${T.marker}`;
    for (const r of [
      await api(`/api/tasks/${T.taskId}`, { method: "PATCH", as: m, body: { title: `Task ${T.marker}` } }),
      await api(`/api/tasks/${T.taskId}/move`, {
        method: "PATCH",
        as: m,
        body: { column_id: col.board.columns[0].id, position: 0 },
      }),
      await api("/api/tasks", { method: "POST", as: m, body: { column_id: col.board.columns[0].id, title: "x" } }),
      await api(`/api/boards/${T.boardId}`, { as: m }),
    ]) {
      expect(r.status, r.text).toBeLessThan(300);
      expect(r.text).not.toContain(hiddenTitle);
    }
  });

  it("cannot use the Voice Inbox (it is one account-wide list of transcripts)", async () => {
    const list = await api("/api/voice-notes", { as: mem });
    expect([403, 404]).toContain(list.status);
    expect(list.text).not.toContain(A.marker);
    const avail = await api("/api/voice-notes/availability", { as: mem });
    expect(avail.body).toEqual({ available: false });
    expect((await api(`/api/voice-notes/${A.voiceNoteId}/structure`, { method: "POST", as: mem, body: { board_id: A.boardId } })).status).toBe(403);
    const apply = await api(`/api/voice-notes/${A.voiceNoteId}/apply`, {
      method: "POST",
      as: mem,
      body: { new_tasks: [{ title: "x", column_id: otherColumnId }] },
    });
    expect(apply.status).toBe(403);
  });

  it("a Pomodoro session in a break on a task that became hidden is dropped", async () => {
    const T = await seedAccount("scope-pomo");
    const m = await addMember(T.owner, "member-scope-pomo@example.test", "member");
    // A session waiting for the next phase (no open time entry) on the other client's task.
    await env.DB.prepare(
      "INSERT INTO pomodoro_sessions (user_id, task_id, phase, status, remaining_ms, cycle) VALUES (?, ?, 'short_break', 'waiting', 300000, 1)",
    )
      .bind(m.id, T.otherTaskId)
      .run();
    const { members } = await ok("/api/account/members", { as: T.owner });
    await ok(`/api/account/members/${members[0].id}`, {
      method: "PATCH",
      as: T.owner,
      body: { viewer_scope: "selected", client_ids: [T.clientId] },
    });
    const left = await env.DB.prepare("SELECT COUNT(*) n FROM pomodoro_sessions WHERE user_id = ?").bind(m.id).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("a stale Pomodoro session is never shown to a limited member", async () => {
    const T = await seedAccount("scope-pomo2");
    const m = await addMember(T.owner, "member-scope-pomo2@example.test", "member", {
      scope: "selected",
      clientIds: [T.clientId],
    });
    await env.DB.prepare(
      "INSERT INTO pomodoro_sessions (user_id, task_id, phase, status, remaining_ms, cycle) VALUES (?, ?, 'short_break', 'waiting', 300000, 1)",
    )
      .bind(m.id, T.otherTaskId)
      .run();
    const r = await ok("/api/pomodoro", { as: m });
    expect(JSON.stringify(r)).not.toContain(T.marker);
    expect(r.session ?? null).toBeNull();
  });

  it("moving a task to a hidden board stops the timer on it and hides the timer", async () => {
    const T = await seedAccount("scope-move");
    const m = await addMember(T.owner, "member-scope-move@example.test", "member", {
      scope: "selected",
      clientIds: [T.clientId],
    });
    await ok(`/api/tasks/${T.taskId}/timer/start`, { method: "POST", as: m });
    expect((await ok("/api/timer/active", { as: m })).active).not.toBeNull();
    const other = await ok(`/api/boards/${T.otherBoardId}`, { as: T.owner });
    await ok(`/api/tasks/${T.taskId}/move`, {
      method: "PATCH",
      as: T.owner,
      body: { column_id: other.board.columns[0].id, position: 0 },
    });
    const active = await ok("/api/timer/active", { as: m });
    expect(active.active).toBeNull();
    expect(JSON.stringify(active)).not.toContain(T.marker);
    // Really stopped, not just hidden by the lookup.
    const open = await env.DB.prepare("SELECT COUNT(*) n FROM time_entries WHERE user_id = ? AND ended_at IS NULL")
      .bind(m.id)
      .first<{ n: number }>();
    expect(open?.n).toBe(0);
  });

  it("the active timer lookup itself ignores a timer on a hidden board", async () => {
    const T = await seedAccount("scope-active");
    const m = await addMember(T.owner, "member-scope-active@example.test", "member", {
      scope: "selected",
      clientIds: [T.clientId],
    });
    // A timer that slipped through (a race): the lookup must not show it.
    await env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), T.otherTaskId, m.id, new Date().toISOString())
      .run();
    const r = await ok("/api/timer/active", { as: m });
    expect(r.active).toBeNull();
    const key = await createApiKey(m);
    const viaMcp = await callTool(key, "get_active_timer", {});
    expect(viaMcp.text).not.toContain(T.marker);
  });
});
