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

describe("client edit conflicts (the client form sends every field)", () => {
  type C = { id: string; name: string; color: string | null; is_personal: boolean; rate_minor: number | null; currency: string; budget: unknown };
  const getClient = async (id: string): Promise<C> =>
    ((await ok("/api/clients", { as: A.owner })).clients as C[]).find((c) => c.id === id)!;
  const formBase = (c: C) => ({
    name: c.name,
    color: c.color,
    is_personal: c.is_personal,
    rate_minor: c.rate_minor,
    currency: c.currency,
    budget: c.budget ?? null,
  });
  const patchClient = (id: string, body: unknown) => api(`/api/clients/${id}`, { method: "PATCH", as: A.owner, body });

  it("a rate changed in another tab survives a save of the name; the same field conflicts", async () => {
    const created = await ok("/api/clients", {
      method: "POST",
      as: A.owner,
      body: { name: "Conflict client", rate_minor: 5000, currency: "EUR" },
    });
    const id = created.client.id;
    const opened = await getClient(id);
    // Another tab (or the AI assistant) raises the rate.
    await ok(`/api/clients/${id}`, { method: "PATCH", as: A.owner, body: { rate_minor: 9000 } });

    // The form saves every field; only the name was changed in it.
    const saved = await patchClient(id, { ...formBase(opened), name: "Renamed client", base: formBase(opened) });
    expect(saved.status).toBe(200);
    const now = await getClient(id);
    expect(now.name).toBe("Renamed client");
    expect(now.rate_minor).toBe(9000);

    // Changing the rate from the stale form is a conflict, with the current client.
    const r = await patchClient(id, { ...formBase(opened), rate_minor: 6000, base: formBase(opened) });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("edit_conflict");
    expect(r.body.fields).toEqual(["rate_minor"]);
    expect(r.body.client.rate_minor).toBe(9000);
    expect((await getClient(id)).rate_minor).toBe(9000);

    const forced = await patchClient(id, { rate_minor: 6000, base: formBase(opened), force: true });
    expect(forced.status).toBe(200);
    expect((await getClient(id)).rate_minor).toBe(6000);
  });

  it("budgets compare by value (hours round-trip through seconds)", async () => {
    const created = await ok("/api/clients", { method: "POST", as: A.owner, body: { name: "Budget client", currency: "EUR" } });
    const id = created.client.id;
    await ok(`/api/clients/${id}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "hours", hours: 12.5, period: "month" } } });
    const opened = await getClient(id);
    // Unchanged budget in the form: no conflict, no write.
    expect((await patchClient(id, { ...formBase(opened), base: formBase(opened) })).status).toBe(200);
    await ok(`/api/clients/${id}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "hours", hours: 20, period: "month" } } });
    const r = await patchClient(id, { budget: { kind: "hours", hours: 15, period: "month" }, base: formBase(opened) });
    expect(r.status).toBe(409);
    expect(r.body.fields).toEqual(["budget"]);
  });
});

describe("edit conflict edge cases", () => {
  it("an hours budget set with finer precision is not a false conflict against the rounded base", async () => {
    const b = await ok("/api/boards", { method: "POST", as: A.owner, body: { name: "Fine budget", client_id: A.clientId } });
    const id = b.board.id;
    const set = await ok(`/api/boards/${id}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "hours", hours: 1.3889, period: "total" } } });
    // The API shows it rounded (what the dialog starts from).
    const shown = set.board.budget;
    const r = await api(`/api/boards/${id}`, {
      method: "PATCH",
      as: A.owner,
      body: { budget: { kind: "hours", hours: 3, period: "total" }, base: { budget: shown } },
    });
    expect(r.status).toBe(200);
  });

  it("an unchanged client name is not checked for duplicates", async () => {
    const one = (await ok("/api/clients", { method: "POST", as: A.owner, body: { name: "Name A", currency: "EUR" } })).client;
    const two = (await ok("/api/clients", { method: "POST", as: A.owner, body: { name: "Name B", currency: "EUR" } })).client;
    // Meanwhile: client one becomes X, client two takes the name A.
    await ok(`/api/clients/${one.id}`, { method: "PATCH", as: A.owner, body: { name: "Name X" } });
    await ok(`/api/clients/${two.id}`, { method: "PATCH", as: A.owner, body: { name: "Name A" } });
    // The stale form of client one still holds "Name A" and changes only the colour.
    const r = await api(`/api/clients/${one.id}`, {
      method: "PATCH",
      as: A.owner,
      body: { name: "Name A", color: "#10b981", base: { name: "Name A", color: one.color } },
    });
    expect(r.status).toBe(200);
    expect(r.body.client.name).toBe("Name X");
  });
});

describe("board and checklist edit conflicts", () => {
  it("renaming a board renamed meanwhile conflicts; one-click actions do not", async () => {
    const b = await ok("/api/boards", { method: "POST", as: A.owner, body: { name: "Conflict board", client_id: A.clientId } });
    const id = b.board.id;
    await ok(`/api/boards/${id}`, { method: "PATCH", as: member, body: { name: "Member's board" } });
    const r = await api(`/api/boards/${id}`, { method: "PATCH", as: A.owner, body: { name: "Owner's board", base: { name: "Conflict board" } } });
    expect(r.status).toBe(409);
    expect(r.body.fields).toEqual(["name"]);
    expect(r.body.board.name).toBe("Member's board");
    // Toggles carry no base: the last click wins.
    expect((await api(`/api/boards/${id}`, { method: "PATCH", as: A.owner, body: { pomodoro_enabled: true } })).status).toBe(200);
  });

  it("renaming a step renamed meanwhile conflicts; ticking it does not", async () => {
    const id = await freshTask();
    const { items } = await ok(`/api/tasks/${id}/checklist`, { method: "POST", as: A.owner, body: { text: "Step one" } });
    const itemId = items[0].id;
    await ok(`/api/checklist/${itemId}`, { method: "PATCH", as: member, body: { text: "Member's step" } });
    const r = await api(`/api/checklist/${itemId}`, { method: "PATCH", as: A.owner, body: { text: "Owner's step", base: { text: "Step one" } } });
    expect(r.status).toBe(409);
    expect(r.body.item.text).toBe("Member's step");
    expect((await api(`/api/checklist/${itemId}`, { method: "PATCH", as: A.owner, body: { done: true } })).status).toBe(200);
  });

  it("base and force do not open another account's board, client or step", async () => {
    const B = await seedAccount("edit-conflicts-c");
    const body = { name: "x", text: "x", base: { name: "y", text: "y" }, force: true };
    expect((await api(`/api/boards/${B.boardId}`, { method: "PATCH", as: A.owner, body })).status).toBe(404);
    expect((await api(`/api/clients/${B.clientId}`, { method: "PATCH", as: A.owner, body })).status).toBe(404);
    expect((await api(`/api/checklist/${B.checklistItemId}`, { method: "PATCH", as: A.owner, body })).status).toBe(404);
  });
});
