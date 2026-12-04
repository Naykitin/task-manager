// Lost updates on tasks: two people edit the same task; the second save must not
// silently overwrite the first. The editor sends `base` (the values it started from):
// only fields this person changed are written, and a field someone else changed
// meanwhile answers 409 `edit_conflict` (unless `force`). Without `base` nothing changes.
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type AccountData, addMember, api, callTool, createApiKey, ok, seedAccount, type Session } from "./helpers.ts";

let A: AccountData;
let member: Session;

type T = { title: string; description: string | null; assignee_id: string | null; column_id: string };
const getTask = async (id: string, _as?: Session): Promise<T> =>
  (await env.DB.prepare("SELECT title, description, assignee_id, column_id FROM tasks WHERE id = ?").bind(id).first<T>())!;
const patch = (id: string, as: Session, body: unknown) => api(`/api/tasks/${id}`, { method: "PATCH", as, body });
const baseOf = (t: T) => ({ title: t.title, description: t.description, assignee_id: t.assignee_id });

let n = 0;
async function freshTask(): Promise<string> {
  const r = await ok("/api/tasks", {
    method: "POST",
    as: A.owner,
    body: { column_id: A.columnId, title: `Conflict task ${++n}`, description: "Original description" },
  });
  return r.task.id;
}

beforeAll(async () => {
  A = await seedAccount("edit-conflicts");
  member = await addMember(A.owner, "member-conflicts@example.test", "member");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in edit conflict tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("task edit conflicts", () => {
  it("the same field changed by a colleague meanwhile: 409 with the current task and who changed it", async () => {
    const id = await freshTask();
    const opened = await getTask(id);
    expect((await patch(id, member, { title: "Member's title" })).status).toBe(200);

    const r = await patch(id, A.owner, { title: "Owner's title", description: opened.description, base: baseOf(opened) });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("edit_conflict");
    expect(r.body.fields).toEqual(["title"]);
    expect(r.body.updated_by).toBe(member.id);
    expect(r.body.updated_by_you).toBe(false);
    expect(r.body.task.title).toBe("Member's title");
    expect((await getTask(id)).title).toBe("Member's title");
  });

  it("force overwrites after the person chose to keep their version", async () => {
    const id = await freshTask();
    const opened = await getTask(id);
    await ok(`/api/tasks/${id}`, { method: "PATCH", as: member, body: { title: "Member's title" } });
    const r = await patch(id, A.owner, { title: "Owner's title", base: baseOf(opened), force: true });
    expect(r.status).toBe(200);
    expect((await getTask(id)).title).toBe("Owner's title");
  });

  it("different fields: both edits are kept, the unchanged field does not overwrite the newer one", async () => {
    const id = await freshTask();
    const opened = await getTask(id);
    await ok(`/api/tasks/${id}`, { method: "PATCH", as: member, body: { title: "Member's title" } });
    // The form sends every field; only the description was changed by the owner.
    const r = await patch(id, A.owner, {
      title: opened.title,
      description: "Owner's description",
      base: baseOf(opened),
    });
    expect(r.status).toBe(200);
    const now = await getTask(id);
    expect(now.title).toBe("Member's title");
    expect(now.description).toBe("Owner's description");
  });

  it("both made the same change: no conflict", async () => {
    const id = await freshTask();
    const opened = await getTask(id);
    await ok(`/api/tasks/${id}`, { method: "PATCH", as: member, body: { title: "Same" } });
    expect((await patch(id, A.owner, { title: "Same", base: baseOf(opened) })).status).toBe(200);
  });

  it("moving the card meanwhile is not a conflict", async () => {
    const id = await freshTask();
    const opened = await getTask(id);
    const other = await ok("/api/columns", { method: "POST", as: A.owner, body: { board_id: A.boardId, name: "Moved here" } });
    await ok(`/api/tasks/${id}/move`, { method: "PATCH", as: member, body: { column_id: other.column.id } });
    expect((await getTask(id)).column_id).toBe(other.column.id);
    expect((await patch(id, A.owner, { title: "Edited", base: baseOf(opened) })).status).toBe(200);
  });

  it("without base the last write wins, as before", async () => {
    const id = await freshTask();
    await ok(`/api/tasks/${id}`, { method: "PATCH", as: member, body: { title: "Member's title" } });
    expect((await patch(id, A.owner, { title: "Owner's title" })).status).toBe(200);
    expect((await getTask(id)).title).toBe("Owner's title");
  });

  it("two simultaneous saves from the same starting point: one wins, the other gets 409", async () => {
    const id = await freshTask();
    const opened = await getTask(id);
    const results = await Promise.all([
      patch(id, A.owner, { title: "Owner's title", base: baseOf(opened) }),
      patch(id, member, { title: "Member's title", base: baseOf(opened) }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200)!.body.task.title;
    expect((await getTask(id)).title).toBe(winner);
  });

  it("does not name the colleague to a member who may not see colleagues' activity", async () => {
    await ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_activity: false } });
    try {
      const id = await freshTask();
      const opened = await getTask(id, member);
      await ok(`/api/tasks/${id}`, { method: "PATCH", as: A.owner, body: { title: "Owner's title" } });
      const r = await patch(id, member, { title: "Member's title", base: baseOf(opened) });
      expect(r.status).toBe(409);
      expect(r.body.updated_by).toBeNull();
    } finally {
      await ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_activity: true } });
    }
  });

  it("another account's task is still 404 with base and force", async () => {
    const B = await seedAccount("edit-conflicts-b");
    const r = await patch(B.taskId, A.owner, { title: "x", base: { title: "y" }, force: true });
    expect(r.status).toBe(404);
  });

  it("removing a member clears them as the last editor", async () => {
    const extra = await addMember(A.owner, "member-conflicts-gone@example.test", "member");
    const id = await freshTask();
    await ok(`/api/tasks/${id}`, { method: "PATCH", as: extra, body: { title: "By a leaver" } });
    await ok(`/api/account/members/${extra.id}`, { method: "DELETE", as: A.owner });
    const row = await env.DB.prepare("SELECT updated_by FROM tasks WHERE id = ?").bind(id).first<{ updated_by: string | null }>();
    expect(row?.updated_by).toBeNull();
  });
});

describe("over MCP", () => {
  it("base_title detects a newer edit; without it the agent writes as before", async () => {
    const id = await freshTask();
    const key = await createApiKey(A.owner);
    const opened = await getTask(id);
    await ok(`/api/tasks/${id}`, { method: "PATCH", as: member, body: { title: "Member's title" } });

    const refused = await callTool(key, "update_task", { task_id: id, title: "Agent's title", base_title: opened.title });
    expect(refused.isError).toBe(true);
    expect((await getTask(id)).title).toBe("Member's title");

    const written = await callTool(key, "update_task", { task_id: id, title: "Agent's title" });
    expect(written.isError).toBeFalsy();
    expect((await getTask(id)).title).toBe("Agent's title");
  });
});
