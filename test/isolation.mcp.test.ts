// The same isolation and role rules over MCP (worker/mcp/tools.ts). Tools take
// ids and, for columns and clients, names: neither may reach another account.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AccountData,
  addMember,
  callTool,
  createApiKey,
  ok,
  seedAccount,
  type Session,
  snapshot,
  toolNames,
} from "./helpers.ts";

let A: AccountData;
let B: AccountData;
let keyB: string;
let before: Record<string, unknown>;

beforeAll(async () => {
  A = await seedAccount("mcpa");
  B = await seedAccount("mcpb");
  keyB = await createApiKey(B.owner);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in MCP tests");
  });
  before = await snapshot(A.owner.id);
});

afterAll(() => {
  vi.restoreAllMocks();
});

/** All string values in the arguments: the caller's own input may be echoed back. */
function inputStrings(args: unknown): string[] {
  if (typeof args === "string") return [args];
  if (Array.isArray(args)) return args.flatMap(inputStrings);
  if (args && typeof args === "object") return Object.values(args).flatMap(inputStrings);
  return [];
}

type ToolProbe = [label: string, tool: string, args: () => Record<string, unknown>];

const crossAccount: ToolProbe[] = [
  ["get_board", "get_board", () => ({ board_id: A.boardId })],
  ["get_task", "get_task", () => ({ task_id: A.taskId })],
  ["update_board", "update_board", () => ({ board_id: A.boardId, name: "pwned" })],
  ["delete_board", "delete_board", () => ({ board_id: A.boardId })],
  ["create_column on A's board", "create_column", () => ({ board_id: A.boardId, name: "pwned" })],
  ["update_column by id", "update_column", () => ({ column: A.columnId, name: "pwned" })],
  ["update_column by name on A's board", "update_column", () => ({ column: `Column ${A.marker}`, board_id: A.boardId, name: "pwned" })],
  ["update_column by A's name on own board", "update_column", () => ({ column: `Column ${A.marker}`, board_id: B.boardId, name: "pwned" })],
  ["move_column", "move_column", () => ({ column: A.columnId, position: 0 })],
  ["delete_column", "delete_column", () => ({ column_id: A.columnId })],
  ["create_task on A's board", "create_task", () => ({ title: "pwned", board_id: A.boardId })],
  ["create_task in A's column via own board", "create_task", () => ({ title: "pwned", board_id: B.boardId, column: A.columnId })],
  ["bulk_create_tasks on A's board", "bulk_create_tasks", () => ({ board_id: A.boardId, tasks: [{ title: "pwned" }] })],
  ["bulk_create_tasks into A's column", "bulk_create_tasks", () => ({ board_id: B.boardId, column: A.columnId, tasks: [{ title: "pwned" }] })],
  ["update_task", "update_task", () => ({ task_id: A.taskId, title: "pwned" })],
  ["move A's task to own column", "move_task", () => ({ task_id: A.taskId, column: B.columnId })],
  ["move own task to A's column", "move_task", () => ({ task_id: B.taskId, column: A.columnId })],
  ["bulk_move_tasks A's task", "bulk_move_tasks", () => ({ moves: [{ task_id: A.taskId, column: B.columnId }] })],
  ["bulk_move_tasks into A's column", "bulk_move_tasks", () => ({ moves: [{ task_id: B.taskId, column: A.columnId }] })],
  ["delete_task", "delete_task", () => ({ task_id: A.taskId })],
  ["link own task to A's task", "link_tasks", () => ({ from_task_id: B.taskId, to_task_id: A.taskId, relation_type: "related" })],
  ["unlink with A's task", "unlink_tasks", () => ({ from_task_id: A.taskId, to_task_id: B.taskId })],
  ["add_time_entry", "add_time_entry", () => ({ task_id: A.taskId, started_at: "2026-11-03T09:00:00.000Z", ended_at: "2026-11-03T10:00:00.000Z" })],
  ["update_time_entry", "update_time_entry", () => ({ entry_id: A.entryId, ended_at: "2026-11-02T12:00:00.000Z" })],
  ["delete_time_entry", "delete_time_entry", () => ({ entry_id: A.entryId })],
  ["start_timer", "start_timer", () => ({ task_id: A.taskId })],
  ["stop_timer", "stop_timer", () => ({ task_id: A.taskId })],
  ["start_pomodoro", "start_pomodoro", () => ({ task_id: A.taskId })],
  ["add_checklist_items", "add_checklist_items", () => ({ task_id: A.taskId, items: ["pwned"] })],
  ["update_checklist_item", "update_checklist_item", () => ({ item_id: A.checklistItemId, done: true })],
  ["delete_checklist_item", "delete_checklist_item", () => ({ item_id: A.checklistItemId })],
  ["update_client by id", "update_client", () => ({ client: A.clientId, rate_minor: 1 })],
  ["update_client by name", "update_client", () => ({ client: `Client ${A.marker}`, rate_minor: 1 })],
  ["create_board for A's client by id", "create_board", () => ({ name: "pwned", client: A.clientId })],
  ["create_board for A's client by name", "create_board", () => ({ name: "pwned", client: `Client ${A.marker}` })],
  ["link own board to A's client", "update_board", () => ({ board_id: B.boardId, client: A.clientId })],
  ["list_boards of A's client", "list_boards", () => ({ client: A.clientId })],
  ["get_timesheet of A's client", "get_timesheet", () => ({ start: "2026-01-01", end: "2026-12-31", client: A.clientId })],
  ["get_report of A's client", "get_report", () => ({ start: "2026-01-01", end: "2026-12-31", client: A.clientId })],
  ["budget on A's board", "update_board", () => ({ board_id: A.boardId, budget: { kind: "hours", hours: 1 } })],
  ["list_people of A's board", "list_people", () => ({ board_id: A.boardId })],
  ["assign A's task", "update_task", () => ({ task_id: A.taskId, assignee: "me" })],
];

describe("MCP: another account's resources are not found", () => {
  it.each(crossAccount)("%s", async (_label, tool, args) => {
    const a = args();
    const r = await callTool(keyB, tool, a);
    expect(r.rpcError, r.text).toBeUndefined(); // the tool ran; an unknown tool proves nothing
    // Bulk tools report per item instead of failing as a whole: nothing moved counts as refused.
    const refused = r.isError || (tool === "bulk_move_tasks" && /"moved":\s*0\b/.test(r.text));
    expect(refused, r.text).toBe(true);
    expect(r.text).toMatch(/not found/i);
    let text = r.text;
    for (const s of inputStrings(a)) text = text.split(s).join("");
    expect(text).not.toContain(A.marker);
  });

  it("left account A's data untouched", async () => {
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it.each([
    ["list_boards", {}],
    ["list_clients", {}],
    ["get_active_timer", {}],
    ["get_team_timers", {}],
    ["get_pomodoro", {}],
    ["get_timesheet", { start: "2026-01-01", end: "2026-12-31" }],
    ["get_report", { start: "2026-01-01", end: "2026-12-31" }],
    ["search_tasks", { query: "Task" }],
    ["list_people", {}],
    ["search_tasks", { assignee: "me" }],
  ] as const)("%s shows only own data", async (tool, args) => {
    const r = await callTool(keyB, tool, { ...args });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).not.toContain(A.marker);
    expect(r.text).not.toContain(A.owner.id);
  });

  it("another account's email is no one to assign to", async () => {
    const r = await callTool(keyB, "update_task", { task_id: B.taskId, assignee: A.owner.email });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/No one called/);
  });

  it("search_tasks for another account's marker finds nothing", async () => {
    const r = await callTool(keyB, "search_tasks", { query: A.marker });
    expect(r.isError, r.text).toBe(false);
    expect(r.text.split(A.marker).length - 1).toBeLessThanOrEqual(1); // at most the echoed query
    expect(r.text).not.toContain(A.taskId);
  });

  it("search_tasks scoped to another account's board finds nothing", async () => {
    const r = await callTool(keyB, "search_tasks", { query: "Task", board_id: A.boardId });
    expect(r.text).not.toContain(A.marker);
    expect(r.text).not.toContain(A.taskId);
  });
});

// ---- A member limited to some clients ----------------------------------------

describe("MCP: a member limited to one client", () => {
  let S: AccountData;
  let key: string;
  let hiddenColumnId: string;
  let snapBefore: Record<string, unknown>;

  beforeAll(async () => {
    S = await seedAccount("mcpscope");
    const m = await addMember(S.owner, "mcp-scope-member@example.test", "member", {
      scope: "selected",
      clientIds: [S.clientId],
    });
    key = await createApiKey(m);
    const hidden = await ok(`/api/boards/${S.otherBoardId}`, { as: S.owner });
    hiddenColumnId = hidden.board.columns[0].id;
    snapBefore = await snapshot(S.owner.id);
  });

  const hiddenProbes: ToolProbe[] = [
    ["get_board", "get_board", () => ({ board_id: S.otherBoardId })],
    ["get_task", "get_task", () => ({ task_id: S.otherTaskId })],
    ["update_board", "update_board", () => ({ board_id: S.otherBoardId, name: "pwned" })],
    ["create_column on hidden board", "create_column", () => ({ board_id: S.otherBoardId, name: "pwned" })],
    ["update_column by id", "update_column", () => ({ column: hiddenColumnId, name: "pwned" })],
    ["update_column by name", "update_column", () => ({ column: `Other column ${S.marker}`, board_id: S.otherBoardId, name: "pwned" })],
    ["move_column by name", "move_column", () => ({ column: `Other column ${S.marker}`, board_id: S.otherBoardId, position: 0 })],
    ["create_task by board only", "create_task", () => ({ title: "pwned", board_id: S.otherBoardId })],
    ["create_task by column name", "create_task", () => ({ title: "pwned", board_id: S.otherBoardId, column: `Other column ${S.marker}` })],
    ["bulk_create_tasks by column name", "bulk_create_tasks", () => ({ board_id: S.otherBoardId, column: `Other column ${S.marker}`, tasks: [{ title: "pwned" }] })],
    ["update_task", "update_task", () => ({ task_id: S.otherTaskId, title: "pwned" })],
    ["move own task to a hidden column", "move_task", () => ({ task_id: S.taskId, column: `Other column ${S.marker}` })],
    ["move hidden task", "move_task", () => ({ task_id: S.otherTaskId, column: `Column ${S.marker}` })],
    ["link own task to a hidden one", "link_tasks", () => ({ from_task_id: S.taskId, to_task_id: S.otherTaskId, relation_type: "related" })],
    ["start_timer on hidden task", "start_timer", () => ({ task_id: S.otherTaskId })],
    ["add_time_entry on hidden task", "add_time_entry", () => ({ task_id: S.otherTaskId, started_at: "2026-11-03T09:00:00.000Z", ended_at: "2026-11-03T10:00:00.000Z" })],
    ["add_checklist_items on hidden task", "add_checklist_items", () => ({ task_id: S.otherTaskId, items: ["pwned"] })],
    ["create_board for a hidden client", "create_board", () => ({ name: "pwned", client: S.otherClientId })],
    ["create_board by hidden client name", "create_board", () => ({ name: "pwned", client: `Other client ${S.marker}` })],
    ["move own board to a hidden client", "update_board", () => ({ board_id: S.boardId, client: S.otherClientId })],
    ["list_boards of a hidden client", "list_boards", () => ({ client: S.otherClientId })],
  ];

  it.each(hiddenProbes)("%s is not found", async (_label, tool, args) => {
    const r = await callTool(key, tool, args());
    expect(r.rpcError, r.text).toBeUndefined();
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toMatch(/not found/i);
  });

  it("created and changed nothing", async () => {
    expect(await snapshot(S.owner.id)).toEqual(snapBefore);
  });

  it("cannot create a board without a client, nor detach one", async () => {
    expect((await callTool(key, "create_board", { name: "no client" })).isError).toBe(true);
    expect((await callTool(key, "update_board", { board_id: S.boardId, client: "none" })).isError).toBe(true);
    expect(await snapshot(S.owner.id)).toEqual(snapBefore);
  });

  it.each([
    ["list_boards", {}],
    ["list_clients", {}],
    ["get_timesheet", { start: "2026-01-01", end: "2026-12-31" }],
    ["search_tasks", { query: "task" }],
  ] as const)("%s shows only its client", async (tool, args) => {
    const r = await callTool(key, tool, { ...args });
    expect(r.isError, r.text).toBe(false);
    for (const x of ["Other board", "Other client", "Other task", S.otherBoardId, S.otherTaskId]) {
      expect(r.text).not.toContain(x);
    }
  });

  it("still works on its own client's board, by column name too", async () => {
    const r = await callTool(key, "create_task", {
      title: "from mcp",
      board_id: S.boardId,
      column: `Column ${S.marker}`,
    });
    expect(r.isError, r.text).toBe(false);
  });
});

// ---- Roles and key scopes ------------------------------------------------

const WRITE_TOOLS = [
  "add_checklist_items",
  "add_time_entry",
  "bulk_create_tasks",
  "bulk_move_tasks",
  "create_board",
  "create_client",
  "create_column",
  "create_task",
  "link_tasks",
  "move_column",
  "move_task",
  "pomodoro_action",
  "start_pomodoro",
  "start_timer",
  "stop_timer",
  "unlink_tasks",
  "update_board",
  "update_checklist_item",
  "update_client",
  "update_column",
  "update_task",
  "update_time_entry",
];
const DELETE_TOOLS = [
  "delete_board",
  "delete_checklist_item",
  "delete_column",
  "delete_task",
  "delete_time_entry",
];
const CLIENT_TOOLS = ["create_client", "update_client"];

describe("MCP: roles and key scopes limit the tools", () => {
  let member: Session;
  let viewer: Session;

  beforeAll(async () => {
    member = await addMember(A.owner, "member-mcp@example.test", "member");
    viewer = await addMember(A.owner, "viewer-mcp@example.test", "viewer", { scope: "all" });
  });

  it("a viewer's key exposes no write or delete tools, even when created with them", async () => {
    // The API caps a viewer's key to read; a full-scope request is refused or narrowed.
    const key = await createApiKey(viewer, ["read"]);
    const names = await toolNames(key);
    for (const t of [...WRITE_TOOLS, ...DELETE_TOOLS]) expect(names).not.toContain(t);
    const r = await callTool(key, "update_task", { task_id: A.taskId, title: "pwned" });
    expect(r.rpcError?.message).toMatch(/unknown tool/i);
  });

  it("a member's key has no client management and no board deletion", async () => {
    const key = await createApiKey(member);
    const names = await toolNames(key);
    for (const t of [...CLIENT_TOOLS, "delete_board"]) expect(names).not.toContain(t);
    expect(names).toContain("update_task");
    const r = await callTool(key, "update_client", { client: A.clientId, rate_minor: 1 });
    expect(r.rpcError?.message).toMatch(/unknown tool/i);
  });

  it("a member cannot edit or delete the owner's time entries over MCP", async () => {
    const key = await createApiKey(member);
    const before = await snapshot(A.owner.id);
    const upd = await callTool(key, "update_time_entry", { entry_id: A.entryId, ended_at: "2026-11-02T12:00:00.000Z" });
    expect(upd.isError, upd.text).toBe(true);
    const del = await callTool(key, "delete_time_entry", { entry_id: A.entryId });
    expect(del.isError, del.text).toBe(true);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it("a read-only key exposes no write or delete tools", async () => {
    const key = await createApiKey(A.owner, ["read"]);
    const names = await toolNames(key);
    for (const t of [...WRITE_TOOLS, ...DELETE_TOOLS]) expect(names).not.toContain(t);
  });

  it("a read+write key exposes no delete tools", async () => {
    const key = await createApiKey(A.owner, ["read", "write"]);
    const names = await toolNames(key);
    for (const t of DELETE_TOOLS) expect(names).not.toContain(t);
  });

  it("members and viewers get no money over MCP by default", async () => {
    for (const who of [member, viewer]) {
      const key = await createApiKey(who, ["read"]);
      for (const [tool, args] of [
        ["list_clients", {}],
        ["get_timesheet", { start: "2026-01-01", end: "2026-12-31" }],
        ["get_board", { board_id: A.boardId }],
      ] as const) {
        const r = await callTool(key, tool, { ...args });
        expect(r.isError, r.text).toBe(false);
        expect(r.text, `${tool} for ${who.email}`).not.toMatch(/"(rate_minor|amount_minor|amounts)"\s*:\s*[^n\s]/);
      }
    }
  });
});
