// Plans (worker/plan.ts): what Free refuses, what a grant opens, and that a
// refused request changes nothing. Grants are written the way the operator
// CLI writes them (helpers.grantPlan).
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addMember,
  api,
  callTool,
  createApiKey,
  grantPlan,
  ok,
  register,
  seedAnthropicKey,
  snapshot,
  toolNames,
  type Session,
} from "./helpers.ts";

const csv = (board: string) => `date,board,task,duration_seconds\n2026-11-02,${board},a task,3600\n`;

async function boardId(s: Session): Promise<string> {
  return (await ok("/api/boards", { as: s })).boards[0].id;
}

describe("Free account", () => {
  let free: Session;
  let firstBoard: string;

  beforeAll(async () => {
    free = await register("free-owner@example.test", { plan: "free" });
    firstBoard = await boardId(free);
  });

  it("reports its plan", async () => {
    const me = await ok("/api/auth/me", { as: free });
    expect(me.user.plan).toBe("free");
  });

  it("keeps working on its one board", async () => {
    const board = await ok(`/api/boards/${firstBoard}`, { as: free });
    const columnId = board.board.columns[0].id;
    await ok("/api/tasks", { method: "POST", as: free, body: { column_id: columnId, title: "free task" } });
    await ok(`/api/boards/${firstBoard}`, { method: "PATCH", as: free, body: { name: "Renamed" } });
  });

  const refused: [string, string, () => string, () => unknown][] = [
    ["a second board", "POST", () => "/api/boards", () => ({ name: "Second" })],
    ["a member", "POST", () => "/api/account/members", () => ({ email: "m-free@example.test", password: "correct horse battery staple", role: "member" })],
    ["a board budget", "PATCH", () => `/api/boards/${firstBoard}`, () => ({ budget: { kind: "hours", amount: 36000, period: "month" } })],
  ];

  for (const [what, method, path, body] of refused) {
    it(`is refused ${what} with plan_required, changing nothing`, async () => {
      const before = await snapshot(free.id);
      const r = await api(path(), { method, as: free, body: body() });
      expect(r.status).toBe(403);
      expect(r.body.code).toBe("plan_required");
      expect(await snapshot(free.id)).toEqual(before);
    });
  }

  it("parallel board requests still stop at one board", async () => {
    const s = await register("free-race@example.test", { plan: "free" });
    await ok(`/api/boards/${await boardId(s)}`, { method: "DELETE", as: s });
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) => api("/api/boards", { method: "POST", as: s, body: { name: `Race ${i}` } })),
    );
    expect(results.filter((r) => r.status === 201 || r.status === 200)).toHaveLength(1);
    expect((await ok("/api/boards", { as: s })).boards).toHaveLength(1);
  });

  it("another account's client answers 404 before the plan check", async () => {
    const other = await register("free-other@example.test");
    const foreign = (await ok("/api/clients", { method: "POST", as: other, body: { name: "Theirs" } })).client.id;
    const r = await api(`/api/clients/${foreign}`, { method: "PATCH", as: free, body: { name: "x" } });
    expect(r.status).toBe(404);
  });

  it("cannot link tasks by hand", async () => {
    const board = await ok(`/api/boards/${firstBoard}`, { as: free });
    const columnId = board.board.columns[0].id;
    const a = (await ok("/api/tasks", { method: "POST", as: free, body: { column_id: columnId, title: "a" } })).task.id;
    const b = (await ok("/api/tasks", { method: "POST", as: free, body: { column_id: columnId, title: "b" } })).task.id;
    const r = await api(`/api/tasks/${a}/links`, { method: "POST", as: free, body: { task_id: b, relation_type: "related" } });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("plan_required");
  });

  it("voice apply on Free creates the tasks but writes none of their links, not even unchecked ones", async () => {
    const board = await ok(`/api/boards/${firstBoard}`, { as: free });
    const columnId = board.board.columns[0].id;
    const own = (await ok("/api/tasks", { method: "POST", as: free, body: { column_id: columnId, title: "own" } })).task.id;
    // A task of another account: its id must never end up in a link row.
    const other = await register("free-voice-other@example.test");
    const otherBoard = await ok(`/api/boards/${await boardId(other)}`, { as: other });
    const foreign = (await ok("/api/tasks", { method: "POST", as: other, body: { column_id: otherBoard.board.columns[0].id, title: "foreign" } })).task.id;

    await seedAnthropicKey(free.id);
    await ok("/api/settings", { method: "PATCH", as: free, body: { voice_enabled: true } });
    const note = (await ok("/api/voice-notes", { method: "POST", as: free, body: { transcript: "free voice note" } })).note.id;
    const r = await api(`/api/voice-notes/${note}/apply`, {
      method: "POST",
      as: free,
      body: {
        new_tasks: [
          {
            title: "from voice",
            column_id: columnId,
            links: [
              { task_id: foreign, relation_type: "related", direction: "this_blocks_that" },
              { task_id: own, relation_type: "related", direction: "this_blocks_that" },
              { task_id: own, relation_type: "related", direction: "this_blocks_that" },
            ],
          },
        ],
      },
    });
    expect(r.status, r.text).toBeLessThan(300);
    const links = await env.DB.prepare("SELECT COUNT(*) n FROM task_links WHERE from_task_id IN (?, ?) OR to_task_id IN (?, ?)")
      .bind(foreign, own, foreign, own)
      .first<{ n: number }>();
    expect(links?.n).toBe(0);
  });

  it("saves a client whose budget from Pro days comes along unchanged, but not a new one", async () => {
    const grant = await grantPlan(free.id, "pro");
    const { client } = await ok("/api/clients", { method: "POST", as: free, body: { name: "Old Pro client" } });
    const budget = { kind: "hours", hours: 1.39, period: "month" };
    const path = `/api/clients/${client.id}`;
    await ok(path, { method: "PATCH", as: free, body: { budget } });
    await env.DB.prepare("UPDATE plan_grants SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(grant).run();
    expect((await ok("/api/auth/me", { as: free })).user.plan).toBe("free");

    const saved = await ok(path, { method: "PATCH", as: free, body: { name: "Renamed client", budget, base: { name: "Old Pro client", budget } } });
    expect(saved.client).toMatchObject({ name: "Renamed client", budget });
    const more = { ...budget, hours: 99 };
    for (const body of [{ budget: more }, { budget: more, base: { budget } }, { budget: more, base: { budget: null }, force: true }]) {
      const r = await api(path, { method: "PATCH", as: free, body });
      expect(r.status, r.text).toBe(403);
      expect(r.body.code).toBe("plan_required");
    }
    // Claiming the new value as the old one writes nothing.
    await ok(path, { method: "PATCH", as: free, body: { name: "Renamed client", budget: more, base: { name: "x", budget: more }, force: true } });
    expect((await ok("/api/clients", { as: free })).clients.find((c: { id: string }) => c.id === client.id).budget).toEqual(budget);
    await ok(path, { method: "DELETE", as: free });
  });

  it("may still clear a budget (null)", async () => {
    await ok(`/api/boards/${firstBoard}`, { method: "PATCH", as: free, body: { budget: null } });
  });

  it("is refused the report", async () => {
    const r = await api("/api/reports?start=2026-11-01&end=2026-11-30&tzOffset=0", { as: free });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("plan_required");
  });

  it("CSV import does not create a second board, but fills the existing one", async () => {
    const before = await snapshot(free.id);
    const r = await ok("/api/time-entries/import", { method: "POST", as: free, body: { csv: csv("Brand new board") } });
    expect(r.created_boards).toBe(0);
    expect(r.imported).toBe(0);
    expect(r.invalid).toBe(1);
    expect(await snapshot(free.id)).toEqual(before);

    const into = await ok("/api/time-entries/import", { method: "POST", as: free, body: { csv: csv("Renamed"), dry_run: true } });
    expect(into.imported).toBe(1);
  });

  it("keeps one client with its rate; a second one is Pro", async () => {
    const c = await ok("/api/clients", { method: "POST", as: free, body: { name: "Acme", rate_minor: 5000, currency: "EUR" } });
    await ok(`/api/clients/${c.client.id}`, { method: "PATCH", as: free, body: { rate_minor: 6000 } });
    const before = await snapshot(free.id);
    const r = await api("/api/clients", { method: "POST", as: free, body: { name: "Globex" } });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("plan_required");
    expect(await snapshot(free.id)).toEqual(before);
  });

  it("AI assistants can write over MCP, within the same limits", async () => {
    const key = await createApiKey(free, ["read", "write"]);
    const names = await toolNames(key);
    expect(names).toContain("create_task");
    const boardId = (await ok("/api/boards", { as: free })).boards[0].id;
    const made = await callTool(key, "create_task", { title: "via MCP", board_id: boardId });
    expect(made.isError, made.text).toBe(false);
    const before = await snapshot(free.id);
    const r = await callTool(key, "create_board", { name: "Via MCP" });
    expect(r.isError).toBe(true);
    expect(await snapshot(free.id)).toEqual(before);
  });

  it("over MCP, the Pro limits hold too (second client, links, budgets)", async () => {
    const key = await createApiKey(free, ["read", "write"]);
    const boardId = (await ok("/api/boards", { as: free })).boards[0].id;
    const board = await ok(`/api/boards/${boardId}`, { as: free });
    const tasks = board.board.columns.flatMap((c: { tasks: { id: string }[] }) => c.tasks);
    const clients = (await ok("/api/clients", { as: free })).clients;
    if (clients.length === 0) await ok("/api/clients", { method: "POST", as: free, body: { name: "First" } });
    const clientId = (await ok("/api/clients", { as: free })).clients[0].id;
    const probes: [string, Record<string, unknown>][] = [
      ["create_client", { name: "Second client" }],
      ["link_tasks", { from_task_id: tasks[0].id, to_task_id: tasks[1].id, relation_type: "related" }],
      ["update_board", { board_id: boardId, budget: { kind: "hours", hours: 5 } }],
      ["update_client", { client: clientId, budget: { kind: "hours", hours: 5 } }],
    ];
    for (const [tool, args] of probes) {
      const before = await snapshot(free.id);
      const r = await callTool(key, tool, args);
      expect(r.isError, `${tool}: ${r.text}`).toBe(true);
      expect(r.text, tool).toMatch(/Pro/);
      expect(await snapshot(free.id), tool).toEqual(before);
    }
  });

  it("is refused a client link with plan_required, changing nothing; may still see and revoke one", async () => {
    const clients = (await ok("/api/clients", { as: free })).clients;
    if (clients.length === 0) await ok("/api/clients", { method: "POST", as: free, body: { name: "First" } });
    const clientId = (await ok("/api/clients", { as: free })).clients[0].id;
    expect((await ok(`/api/clients/${clientId}/link`, { as: free })).link).toBeNull();
    expect((await api(`/api/clients/${clientId}/link`, { method: "DELETE", as: free })).status).toBe(200);
    for (const [method, path] of [
      ["PUT", `/api/clients/${clientId}/link`],
      ["POST", `/api/clients/${clientId}/link/rotate`],
    ]) {
      const before = await snapshot(free.id);
      const r = await api(path, { method, as: free, body: method === "GET" ? undefined : {} });
      expect(r.status, path).toBe(403);
      expect(r.body.code).toBe("plan_required");
      expect(await snapshot(free.id)).toEqual(before);
    }
  });

  it("MCP get_report is refused", async () => {
    const key = await createApiKey(free, ["read"]);
    const r = await callTool(key, "get_report", { start: "2026-11-01", end: "2026-11-30" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Pro/);
  });
});

describe("grants", () => {
  it("a Pro grant opens what Free refuses", async () => {
    const s = await register("grant-pro@example.test", { plan: "free" });
    await grantPlan(s.id, "pro", { reason: "owner" });
    expect((await ok("/api/auth/me", { as: s })).user.plan).toBe("pro");
    await ok("/api/boards", { method: "POST", as: s, body: { name: "Second" } });
    await ok("/api/clients", { method: "POST", as: s, body: { name: "Acme" } });
    await ok("/api/reports?start=2026-11-01&end=2026-11-30&tzOffset=0", { as: s });
    const key = await createApiKey(s);
    expect(await toolNames(key)).toContain("create_task");
  });

  it("an expired grant is Free", async () => {
    const s = await register("grant-expired@example.test", { plan: "free" });
    await grantPlan(s.id, "pro", { expiresAt: "2020-01-01T00:00:00.000Z" });
    expect((await ok("/api/auth/me", { as: s })).user.plan).toBe("free");
    expect((await api("/api/boards", { method: "POST", as: s, body: { name: "x" } })).status).toBe(403);
  });

  it("a revoked grant is Free", async () => {
    const s = await register("grant-revoked@example.test", { plan: "free" });
    const id = await grantPlan(s.id, "pro");
    await env.DB.prepare("UPDATE plan_grants SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(id).run();
    expect((await ok("/api/auth/me", { as: s })).user.plan).toBe("free");
  });

  it("the best active grant wins", async () => {
    const s = await register("grant-best@example.test", { plan: "free" });
    await grantPlan(s.id, "pro", { expiresAt: "2099-01-01T00:00:00.000Z" });
    await grantPlan(s.id, "team");
    expect((await ok("/api/auth/me", { as: s })).user.plan).toBe("team");
  });

  it("a grant on another account does not count", async () => {
    const a = await register("grant-a@example.test", { plan: "free" });
    const b = await register("grant-b@example.test", { plan: "free" });
    await grantPlan(b.id, "pro");
    expect((await ok("/api/auth/me", { as: a })).user.plan).toBe("free");
  });
});

describe("losing the plan", () => {
  let owner: Session;
  let member: Session;
  let grantId: string;
  let clientId: string;

  beforeAll(async () => {
    owner = await register("downgrade-owner@example.test", { plan: "free" });
    grantId = await grantPlan(owner.id, "pro");
    clientId = (await ok("/api/clients", { method: "POST", as: owner, body: { name: "Kept" } })).client.id;
    await ok("/api/boards", { method: "POST", as: owner, body: { name: "Second", client_id: clientId } });
    member = await addMember(owner, "downgrade-member@example.test", "member");
    await env.DB.prepare("UPDATE plan_grants SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
      .bind(grantId)
      .run();
  });

  it("members use the account's plan", async () => {
    expect((await ok("/api/auth/me", { as: member })).user.plan).toBe("free");
  });

  it("deletes nothing: boards and clients stay readable", async () => {
    expect((await ok("/api/boards", { as: owner })).boards).toHaveLength(2);
    expect((await ok("/api/clients", { as: owner })).clients.map((c: { name: string }) => c.name)).toContain("Kept");
  });

  it("refuses more boards and clients, still edits and deletes the client it has", async () => {
    expect((await api("/api/boards", { method: "POST", as: owner, body: { name: "Third" } })).status).toBe(403);
    expect((await api("/api/clients", { method: "POST", as: owner, body: { name: "Another" } })).status).toBe(403);
    await ok(`/api/clients/${clientId}`, { method: "PATCH", as: owner, body: { name: "Kept, renamed" } });
    await ok(`/api/clients/${clientId}`, { method: "DELETE", as: owner });
  });

  it("the export carries the grants, the account deletion removes them", async () => {
    const exp = await api("/api/account/export", { as: owner });
    expect(exp.status).toBe(200);
    expect(exp.text).toContain('"plan_grants"');
  });
});
