// Task assignees: who may be assigned, who may assign, and that an assignment
// goes away when the person can no longer see the task (lib/scope.ts).
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addMember,
  api,
  callTool,
  createApiKey,
  ok,
  seedAccount,
  type AccountData,
  type Session,
} from "./helpers.ts";

const assigneeOf = async (taskId: string) =>
  (await env.DB.prepare("SELECT assignee_id FROM tasks WHERE id = ?").bind(taskId).first<{ assignee_id: string | null }>())
    ?.assignee_id ?? null;

async function newTaskOn(owner: Session, boardId: string, title: string): Promise<string> {
  const board = await ok(`/api/boards/${boardId}`, { as: owner });
  return (await ok("/api/tasks", { method: "POST", as: owner, body: { column_id: board.board.columns[0].id, title } })).task.id;
}

describe("assigning", () => {
  let A: AccountData;
  let member: Session;
  let viewer: Session;

  beforeAll(async () => {
    A = await seedAccount("asg");
    member = await addMember(A.owner, "asg-member@example.test", "member");
    viewer = await addMember(A.owner, "asg-viewer@example.test", "viewer", { scope: "all" });
  });

  it("the owner assigns a member, and the board shows it", async () => {
    await ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: A.owner, body: { assignee_id: member.id } });
    const board = await ok(`/api/boards/${A.boardId}`, { as: A.owner });
    const task = board.board.columns.flatMap((c: { tasks: { id: string }[] }) => c.tasks).find((t: { id: string }) => t.id === A.taskId);
    expect(task.assignee_id).toBe(member.id);
  });

  it("a member assigns themselves, and finds it with assignee=me", async () => {
    const id = await newTaskOn(A.owner, A.boardId, "mine");
    await ok(`/api/tasks/${id}`, { method: "PATCH", as: member, body: { assignee_id: member.id } });
    const found = await ok("/api/tasks/search?assignee=me", { as: member });
    expect(found.tasks.map((t: { id: string }) => t.id)).toContain(id);
  });

  it("a task can be created assigned, and unassigned with null", async () => {
    const board = await ok(`/api/boards/${A.boardId}`, { as: A.owner });
    const created = await ok("/api/tasks", {
      method: "POST",
      as: A.owner,
      body: { column_id: board.board.columns[0].id, title: "assigned at birth", assignee_id: A.owner.id },
    });
    expect(created.task.assignee_id).toBe(A.owner.id);
    await ok(`/api/tasks/${created.task.id}`, { method: "PATCH", as: A.owner, body: { assignee_id: null } });
    expect(await assigneeOf(created.task.id)).toBeNull();
  });

  it("a viewer cannot be assigned, nor assign", async () => {
    const r = await api(`/api/tasks/${A.taskId}`, { method: "PATCH", as: A.owner, body: { assignee_id: viewer.id } });
    expect(r.status).toBe(400);
    const r2 = await api(`/api/tasks/${A.taskId}`, { method: "PATCH", as: viewer, body: { assignee_id: viewer.id } });
    expect(r2.status).toBe(403);
  });

  it("people lists everyone, and who may be assigned on a board", async () => {
    const r = await ok(`/api/account/people?board_id=${A.boardId}`, { as: member });
    const byId = new Map(r.people.map((p: { id: string; role: string; assignable: boolean }) => [p.id, p]));
    expect(byId.get(A.owner.id)).toMatchObject({ role: "owner", assignable: true });
    expect(byId.get(member.id)).toMatchObject({ role: "member", assignable: true });
    // Viewers (often the owner's clients) are listed to the owner only.
    expect(byId.has(viewer.id)).toBe(false);
    const owners = await ok(`/api/account/people?board_id=${A.boardId}`, { as: A.owner });
    const viewerRow = owners.people.find((p: { id: string }) => p.id === viewer.id);
    expect(viewerRow).toMatchObject({ role: "viewer", assignable: false });
  });

  it("a viewer sees no people and no assignees", async () => {
    await ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: A.owner, body: { assignee_id: member.id } });
    expect((await ok(`/api/account/people?board_id=${A.boardId}`, { as: viewer })).people).toEqual([]);
    const board = await ok(`/api/boards/${A.boardId}`, { as: viewer });
    const tasks = board.board.columns.flatMap((c: { tasks: { assignee_id: string | null }[] }) => c.tasks);
    expect(tasks.every((t: { assignee_id: string | null }) => t.assignee_id === null)).toBe(true);
    expect((await api("/api/tasks/search?assignee=me", { as: viewer })).status).toBe(403);
    const found = await ok("/api/tasks/search?q=Task", { as: viewer });
    expect(found.tasks.every((t: { assignee_id: string | null }) => t.assignee_id === null)).toBe(true);
  });

  it("a too long assignee filter is refused", async () => {
    expect((await api(`/api/tasks/search?assignee=${"x".repeat(101)}`, { as: A.owner })).status).toBe(400);
  });

  it("MCP create_task takes steps, and a bad step creates nothing", async () => {
    const key = await createApiKey(A.owner);
    const r = await callTool(key, "create_task", { title: "with steps", board_id: A.boardId, steps: ["one", "two"] });
    expect(r.isError, r.text).toBe(false);
    const task = JSON.parse(r.text).task;
    expect(task.checklist.map((i: { text: string }) => i.text)).toEqual(["one", "two"]);

    const count = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE title = 'bad steps'").first<{ n: number }>())?.n;
    const bad = await callTool(key, "create_task", { title: "bad steps", board_id: A.boardId, steps: ["ok", ""] });
    expect(bad.isError).toBe(true);
    expect(await count()).toBe(0);
  });

  it("MCP assigns by email and by me, and lists people", async () => {
    const key = await createApiKey(A.owner);
    const r = await callTool(key, "update_task", { task_id: A.otherTaskId, assignee: "asg-member@example.test" });
    expect(r.isError, r.text).toBe(false);
    expect(await assigneeOf(A.otherTaskId)).toBe(member.id);
    await callTool(key, "update_task", { task_id: A.otherTaskId, assignee: "me" });
    expect(await assigneeOf(A.otherTaskId)).toBe(A.owner.id);
    const people = await callTool(key, "list_people", {});
    expect(people.text).toContain("asg-viewer@example.test");
    const mine = await callTool(key, "search_tasks", { assignee: "me" });
    expect(mine.text).toContain(A.otherTaskId);
  });
});

describe("an assignment goes away when the person can no longer see the task", () => {
  let A: AccountData;
  let member: Session;
  let memberId: string;

  beforeAll(async () => {
    A = await seedAccount("asg2");
    member = await addMember(A.owner, "asg2-member@example.test", "member");
    memberId = member.id;
  });

  async function assignFresh(boardId: string): Promise<string> {
    const id = await newTaskOn(A.owner, boardId, "to do");
    await ok(`/api/tasks/${id}`, { method: "PATCH", as: A.owner, body: { assignee_id: memberId } });
    expect(await assigneeOf(id)).toBe(memberId);
    return id;
  }

  it("a member limited to one client cannot be assigned on another client's board", async () => {
    await ok(`/api/account/members/${memberId}`, {
      method: "PATCH",
      as: A.owner,
      body: { role: "member", viewer_scope: "selected", client_ids: [A.clientId] },
    });
    const id = await newTaskOn(A.owner, A.otherBoardId, "hidden from them");
    const r = await api(`/api/tasks/${id}`, { method: "PATCH", as: A.owner, body: { assignee_id: memberId } });
    expect(r.status).toBe(400);
    await ok(`/api/account/members/${memberId}`, { method: "PATCH", as: A.owner, body: { role: "member", viewer_scope: "all" } });
  });

  it("narrowing the member's clients unassigns tasks on the other boards", async () => {
    const id = await assignFresh(A.otherBoardId);
    const kept = await assignFresh(A.boardId);
    await ok(`/api/account/members/${memberId}`, {
      method: "PATCH",
      as: A.owner,
      body: { role: "member", viewer_scope: "selected", client_ids: [A.clientId] },
    });
    expect(await assigneeOf(id)).toBeNull();
    expect(await assigneeOf(kept)).toBe(memberId);
    await ok(`/api/account/members/${memberId}`, { method: "PATCH", as: A.owner, body: { role: "member", viewer_scope: "all" } });
  });

  it("moving a task to a board they cannot see unassigns it", async () => {
    await ok(`/api/account/members/${memberId}`, {
      method: "PATCH",
      as: A.owner,
      body: { role: "member", viewer_scope: "selected", client_ids: [A.clientId] },
    });
    const id = await assignFresh(A.boardId);
    const other = await ok(`/api/boards/${A.otherBoardId}`, { as: A.owner });
    await ok(`/api/tasks/${id}/move`, { method: "PATCH", as: A.owner, body: { column_id: other.board.columns[0].id } });
    expect(await assigneeOf(id)).toBeNull();
    await ok(`/api/account/members/${memberId}`, { method: "PATCH", as: A.owner, body: { role: "member", viewer_scope: "all" } });
  });

  it("making the board private unassigns members", async () => {
    const id = await assignFresh(A.otherBoardId);
    await ok(`/api/boards/${A.otherBoardId}`, { method: "PATCH", as: A.owner, body: { private: true } });
    expect(await assigneeOf(id)).toBeNull();
    await ok(`/api/boards/${A.otherBoardId}`, { method: "PATCH", as: A.owner, body: { private: false } });
  });

  it("turning the member into a viewer unassigns them", async () => {
    const id = await assignFresh(A.boardId);
    await ok(`/api/account/members/${memberId}`, { method: "PATCH", as: A.owner, body: { role: "viewer", viewer_scope: "all" } });
    expect(await assigneeOf(id)).toBeNull();
    await ok(`/api/account/members/${memberId}`, { method: "PATCH", as: A.owner, body: { role: "member", viewer_scope: "all" } });
  });

  it("removing the member unassigns them", async () => {
    const id = await assignFresh(A.boardId);
    await ok(`/api/account/members/${memberId}`, { method: "DELETE", as: A.owner });
    expect(await assigneeOf(id)).toBeNull();
  });
});
