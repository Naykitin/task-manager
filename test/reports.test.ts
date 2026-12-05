// Reports and budgets (worker/routes/reports.ts, lib/budget.ts): totals, billable time
// and money per client and board; budgets used up to N%; the same visibility and money
// rules as everywhere else.
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type AccountData, addMember, api, callTool, createApiKey, ok, seedAccount, type Session } from "./helpers.ts";

const NOV = "start=2026-11-01&end=2026-11-30";
let A: AccountData;
let member: Session;
let narrowed: Session;
let viewer: Session;
let personalBoardId: string;

/** A finished entry straight in the database, at a given time, with the client's rate snapshot. */
async function entry(taskId: string, userId: string, startIso: string, secs: number) {
  const end = new Date(new Date(startIso).getTime() + secs * 1000).toISOString();
  await ok(`/api/tasks/${taskId}/time-entries`, {
    method: "POST",
    as: A.owner,
    body: { started_at: startIso, ended_at: end },
  });
  void userId;
}

beforeAll(async () => {
  A = await seedAccount("reports");
  // Seeded: 1.5 h on the client's board (rate 50.00 EUR) on 2026-11-02.
  // Add 1 h on the other client's board (70.00 EUR) and 0.5 h on the board without a client.
  await entry(A.otherTaskId, A.owner.id, "2026-11-10T09:00:00.000Z", 3600);
  const def = await ok(`/api/boards/${A.defaultBoardId}`, { as: A.owner });
  const defTask = def.board.columns.flatMap((c: { tasks: { id: string }[] }) => c.tasks)[0].id;
  await entry(defTask, A.owner.id, "2026-11-11T09:00:00.000Z", 1800);
  // A personal project with a rate: time on it is never billable.
  const personal = await ok("/api/clients", { method: "POST", as: A.owner, body: { name: "My own thing", is_personal: true, rate_minor: 9000, currency: "EUR" } });
  const pb = await ok("/api/boards", { method: "POST", as: A.owner, body: { name: "Own board", client_id: personal.client.id } });
  personalBoardId = pb.board.id;
  const pbd = await ok(`/api/boards/${pb.board.id}`, { as: A.owner });
  const pt = await ok("/api/tasks", { method: "POST", as: A.owner, body: { column_id: pbd.board.columns[0].id, title: "own" } });
  await entry(pt.task.id, A.owner.id, "2026-11-12T09:00:00.000Z", 3600);

  member = await addMember(A.owner, "member-reports@example.test", "member");
  narrowed = await addMember(A.owner, "narrowed-reports@example.test", "member", { scope: "selected", clientIds: [A.clientId] });
  viewer = await addMember(A.owner, "viewer-reports@example.test", "viewer");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in report tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("report", () => {
  it("sums total, billable and money for the owner", async () => {
    const r = await ok(`/api/reports?${NOV}`, { as: A.owner });
    expect(r.totals.seconds).toBe(5400 + 3600 + 1800 + 3600);
    expect(r.totals.billable_seconds).toBe(5400 + 3600); // no client and personal: not billable
    expect(r.totals.amounts).toEqual([{ currency: "EUR", amount_minor: 7500 + 7000 }]);
    const names = r.clients.map((c: { name: string }) => c.name);
    expect(names).toEqual(expect.arrayContaining(["No client", "My own thing"]));
    const own = r.boards.find((b: { id: string }) => b.id === personalBoardId);
    expect(own.seconds).toBe(3600);
    expect(own.billable_seconds).toBe(0);
  });

  it("filters by client, and by no client", async () => {
    const one = await ok(`/api/reports?${NOV}&client_id=${A.clientId}`, { as: A.owner });
    expect(one.totals.seconds).toBe(5400);
    const none = await ok(`/api/reports?${NOV}&client_id=none`, { as: A.owner });
    expect(none.totals.seconds).toBe(1800);
  });

  it("survives a junk timezone offset", async () => {
    expect((await api(`/api/reports?${NOV}&tzOffset=1e15`, { as: A.owner })).status).toBe(200);
  });

  it("validates the period", async () => {
    expect((await api("/api/reports?start=2026-11-30&end=2026-11-01", { as: A.owner })).status).toBe(400);
    expect((await api("/api/reports?start=bad&end=2026-11-01", { as: A.owner })).status).toBe(400);
  });

  it("hides money from a member who may not see it, keeps the hours", async () => {
    const r = await ok(`/api/reports?${NOV}`, { as: member });
    expect(r.totals.seconds).toBe(5400 + 3600 + 1800 + 3600);
    expect(JSON.stringify(r)).not.toMatch(/amount_minor|"amounts"|"currency"|rate_minor|billable_seconds/);
  });

  it("a member limited to one client sees only that client's time", async () => {
    const r = await ok(`/api/reports?${NOV}`, { as: narrowed });
    expect(r.totals.seconds).toBe(5400);
    expect(r.clients.map((c: { id: string }) => c.id)).toEqual([A.clientId]);
    expect(JSON.stringify(r)).not.toContain("Other board");
  });
});

describe("report by person", () => {
  it("lists every login with its time; people add up to the total", async () => {
    const r = await ok(`/api/reports?${NOV}`, { as: A.owner });
    expect(r.people).toHaveLength(4); // owner, member, narrowed member, viewer
    const owner = r.people.find((p: { id: string }) => p.id === A.owner.id);
    expect(owner.seconds).toBe(r.totals.seconds);
    expect(r.people.reduce((s: number, p: { seconds: number }) => s + p.seconds, 0)).toBe(r.totals.seconds);
    expect(owner.amounts).toEqual(r.totals.amounts);
  });

  it("a member sees people without money; a narrowed one only the time on their clients", async () => {
    const m = await ok(`/api/reports?${NOV}`, { as: member });
    expect(m.people).toHaveLength(3); // owner, members; the viewer is listed to the owner only
    expect(JSON.stringify(m.people)).not.toMatch(/amount|currency|billable_seconds/);
    const n = await ok(`/api/reports?${NOV}`, { as: narrowed });
    const total = n.people.reduce((s: number, p: { seconds: number }) => s + p.seconds, 0);
    expect(total).toBe(5400);
  });

  it("a viewer sees no people", async () => {
    const r = await ok(`/api/reports?${NOV}`, { as: viewer });
    expect(r.people).toEqual([]);
  });

  it("an account with one login has no people rows", async () => {
    const solo = await seedAccount("reports-solo");
    const r = await ok(`/api/reports?${NOV}`, { as: solo.owner });
    expect(r.people).toEqual([]);
  });
});

describe("budgets", () => {
  it("only the owner sets them; values are checked", async () => {
    expect((await api(`/api/clients/${A.clientId}`, { method: "PATCH", as: member, body: { budget: { kind: "hours", hours: 2 } } })).status).toBe(403);
    expect((await api(`/api/boards/${A.boardId}`, { method: "PATCH", as: member, body: { budget: { kind: "hours", hours: 2 } } })).status).toBe(403);
    for (const bad of [{ kind: "hours", hours: 0.0001 }, { kind: "days", hours: 1 }, { kind: "hours", hours: -1 }, { kind: "hours", hours: 1, period: "week" }, { kind: "money", amount_minor: 1.5 }, "x"]) {
      expect((await api(`/api/clients/${A.clientId}`, { method: "PATCH", as: A.owner, body: { budget: bad } })).status, JSON.stringify(bad)).toBe(400);
    }
    // A money budget on a board without a client has no currency to count in.
    expect((await api(`/api/boards/${A.defaultBoardId}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "money", amount_minor: 1000 } } })).status).toBe(400);
  });

  it("reports how much of each budget is used", async () => {
    await ok(`/api/clients/${A.clientId}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "hours", hours: 2 } } });
    await ok(`/api/clients/${A.otherClientId}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "money", amount_minor: 10000 } } });
    await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "hours", hours: 10, period: "month" } } });
    const r = await ok(`/api/reports?${NOV}`, { as: A.owner });
    const by = (scope: string, id: string) => r.budgets.find((b: { scope: string; id: string }) => b.scope === scope && b.id === id);
    expect(by("client", A.clientId)).toMatchObject({ kind: "hours", period: "total", limit: 7200, spent: 5400, ratio: 0.75 });
    expect(by("client", A.otherClientId)).toMatchObject({ kind: "money", limit: 10000, spent: 7000, currency: "EUR", ratio: 0.7 });
    // "month" counts this calendar month only: the November time is not in it.
    expect(by("board", A.boardId)).toMatchObject({ kind: "hours", period: "month", spent: 0 });
    // The client list carries the setting.
    const clients = await ok("/api/clients", { as: A.owner });
    expect(clients.clients.find((c: { id: string }) => c.id === A.clientId).budget).toEqual({ kind: "hours", period: "total", hours: 2 });
  });

  it("a member without money sees hours budgets, not money ones", async () => {
    const r = await ok(`/api/reports?${NOV}`, { as: member });
    expect(r.budgets.some((b: { kind: string }) => b.kind === "money")).toBe(false);
    expect(r.budgets.some((b: { id: string }) => b.id === A.clientId)).toBe(true);
    const clients = await ok("/api/clients", { as: member });
    expect(clients.clients.find((c: { id: string }) => c.id === A.otherClientId).budget).toEqual({ kind: "money", period: "total" });
  });

  it("a limited member sees only the budgets of its clients", async () => {
    const r = await ok(`/api/reports?${NOV}`, { as: narrowed });
    expect(r.budgets.map((b: { id: string }) => b.id).sort()).toEqual([A.boardId, A.clientId].sort());
  });

  it("time on a private board does not show through a client's budget for members", async () => {
    await ok(`/api/boards/${A.otherBoardId}`, { method: "PATCH", as: A.owner, body: { budget: { kind: "hours", hours: 4 } } });
    await env.DB.prepare("UPDATE user_settings SET members_see_money = 0 WHERE user_id = ?").bind(A.owner.id).run();
    await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { private: true } });
    try {
      const owner = await ok(`/api/reports?${NOV}`, { as: A.owner });
      const m = await ok(`/api/reports?${NOV}`, { as: member });
      const spentOwner = owner.budgets.find((b: { id: string }) => b.id === A.clientId).spent;
      const spentMember = m.budgets.find((b: { id: string }) => b.id === A.clientId).spent;
      expect(spentOwner).toBe(5400);
      expect(spentMember).toBe(0);
      expect(m.budgets.some((b: { id: string }) => b.id === A.boardId)).toBe(false);
    } finally {
      await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { private: false } });
    }
  });

  it("null removes a budget", async () => {
    await ok(`/api/boards/${A.otherBoardId}`, { method: "PATCH", as: A.owner, body: { budget: null } });
    const r = await ok(`/api/reports?${NOV}`, { as: A.owner });
    expect(r.budgets.some((b: { id: string }) => b.id === A.otherBoardId)).toBe(false);
  });
});

describe("MCP get_report", () => {
  it("answers for the owner and hides money for a member", async () => {
    const ownerKey = await createApiKey(A.owner);
    const r = await callTool(ownerKey, "get_report", { start: "2026-11-01", end: "2026-11-30" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain('"billable_seconds": 9000');
    const memberKey = await createApiKey(member);
    const m = await callTool(memberKey, "get_report", { start: "2026-11-01", end: "2026-11-30" });
    expect(m.isError, m.text).toBe(false);
    expect(m.text).not.toMatch(/amount_minor|"currency"/);
  });

  it("lists people for the owner, none for a viewer, only visible time for a narrowed member", async () => {
    const args = { start: "2026-11-01", end: "2026-11-30" };
    const o = await callTool(await createApiKey(A.owner), "get_report", args);
    expect(o.isError, o.text).toBe(false);
    expect(JSON.parse(o.text).people).toHaveLength(4);
    const v = await callTool(await createApiKey(viewer, ["read"]), "get_report", args);
    expect(v.isError, v.text).toBe(false);
    expect(JSON.parse(v.text).people).toEqual([]);
    const n = await callTool(await createApiKey(narrowed), "get_report", args);
    expect(n.isError, n.text).toBe(false);
    const people = JSON.parse(n.text).people as { seconds: number }[];
    expect(people.reduce((t, p) => t + p.seconds, 0)).toBe(5400);
  });

  it("sets a budget through update_client (owner)", async () => {
    const ownerKey = await createApiKey(A.owner);
    const r = await callTool(ownerKey, "update_client", { client: A.clientId, budget: { kind: "hours", hours: 3, period: "month" } });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain('"hours": 3');
  });
});
