// D1 reads per request (perf audit 2026-12-05, round 2): bounds that fail when a change
// makes a hot path read much more, plus the behaviour those shortcuts must keep.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, api, callTool, createApiKey, ok, register, TERMS, type Session } from "./helpers.ts";
import { meter } from "./d1-meter.ts";

const count = (hits: { sql: string }[], re: RegExp) => hits.filter((h) => re.test(h.sql)).length;

describe("MCP list_boards on a big account", () => {
  let owner: Session;
  let key: string;
  let bigBoard: string;
  let smallBoard: string;

  beforeAll(async () => {
    owner = await register("reads-big@example.test");
    key = await createApiKey(owner, ["read"]);
    bigBoard = (await ok("/api/boards", { method: "POST", as: owner, body: { name: "Big" } })).board.id;
    smallBoard = (await ok("/api/boards", { method: "POST", as: owner, body: { name: "Small" } })).board.id;
    const cols = async (id: string) =>
      (await ok(`/api/boards/${id}`, { as: owner })).board.columns.map((c: { id: string }) => c.id) as string[];
    const big = await cols(bigBoard);
    const small = await cols(smallBoard);
    const stmts: D1PreparedStatement[] = [];
    const add = (col: string, i: number) =>
      stmts.push(env.DB.prepare("INSERT INTO tasks (id, column_id, title, position) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), col, `T ${i}`, i * 1024));
    for (let i = 0; i < 2000; i++) add(big[i % big.length], i);
    for (let i = 0; i < 7; i++) add(small[0], i);
    for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
  });

  it("does not count tasks unless asked (2,000 tasks: was ~2,100 rows read a call)", async () => {
    let r!: Awaited<ReturnType<typeof callTool>>;
    const m = await meter(async () => (r = await callTool(key, "list_boards", {})));
    expect(r.isError).toBeFalsy();
    const boards = JSON.parse(r.text).boards as Record<string, unknown>[];
    expect(boards.map((b) => b.id)).toEqual(expect.arrayContaining([bigBoard, smallBoard]));
    expect(boards.every((b) => !("task_count" in b))).toBe(true);
    // Auth (key + identity), the boards, the audit log: a handful of rows, not one per task.
    expect(m.rows).toBeLessThan(100);
  });

  it("counts them with include_counts=true", async () => {
    let r!: Awaited<ReturnType<typeof callTool>>;
    const m = await meter(async () => (r = await callTool(key, "list_boards", { include_counts: true })));
    const boards = JSON.parse(r.text).boards as { id: string; task_count: number }[];
    const byId = Object.fromEntries(boards.map((b) => [b.id, b.task_count]));
    expect([byId[bigBoard], byId[smallBoard]]).toEqual([2000, 7]);
    expect(m.rows).toBeGreaterThan(2000); // the cost the default avoids
  });
});

describe("one query per request for the login (Terms gate and auto-stop ride on it)", () => {
  it("REST: no separate Terms or auto-stop lookup", async () => {
    const me = await register("reads-rest@example.test");
    const m = await meter(() => ok("/api/timer/active", { as: me }));
    expect(count(m.hits, /terms_acceptances/)).toBe(1); // inside the session query
    expect(count(m.hits, /auto_stop_hours/)).toBe(1); // the same statement
    expect(m.hits.find((h) => /terms_acceptances/.test(h.sql))?.sql).toMatch(/JOIN sessions/);
  });

  it("MCP: the same", async () => {
    const me = await register("reads-mcp@example.test");
    const key = await createApiKey(me);
    const m = await meter(() => callTool(key, "get_active_timer", {}));
    expect(count(m.hits, /terms_acceptances/)).toBe(1);
    expect(count(m.hits, /auto_stop_hours/)).toBe(1);
    expect(m.hits.find((h) => /terms_acceptances/.test(h.sql))?.sql).toMatch(/FROM api_keys/);
  });
});

describe("the Terms gate from the identity row", () => {
  it("an acceptance of an older version only does not count; the current one does", async () => {
    const me = await register("reads-terms@example.test");
    const key = await createApiKey(me);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM terms_acceptances WHERE user_id = ?").bind(me.id),
      env.DB.prepare("INSERT INTO terms_acceptances (user_id, version, accepted_at) VALUES (?, 'test-terms-0', ?)").bind(me.id, new Date().toISOString()),
    ]);
    expect((await api("/api/boards", { as: me })).body.code).toBe("terms_pending");
    expect((await ok("/api/auth/me", { as: me })).user.terms_pending).toBe(TERMS);
    expect((await callTool(key, "list_boards", {})).isError).toBe(true);
    await ok("/api/account/terms", { method: "POST", as: me, body: { version: TERMS } });
    expect((await api("/api/boards", { as: me })).status).toBe(200);
    expect((await ok("/api/auth/me", { as: me })).user.terms_pending).toBeUndefined();
    expect((await callTool(key, "list_boards", {})).isError).toBe(false);
  });
});

describe("auto-stop from the identity row", () => {
  const age = (userId: string, hours: number) =>
    env.DB.prepare("UPDATE time_entries SET started_at = ? WHERE user_id = ? AND ended_at IS NULL")
      .bind(new Date(Date.now() - hours * 3_600_000).toISOString(), userId)
      .run();
  const entry = (userId: string) =>
    env.DB.prepare("SELECT started_at, ended_at, duration_seconds FROM time_entries WHERE user_id = ? ORDER BY rowid DESC LIMIT 1")
      .bind(userId)
      .first<{ started_at: string; ended_at: string | null; duration_seconds: number | null }>();

  it("uses the login's own limit (a member's, not the owner's), read on every request", async () => {
    const owner = await register("reads-auto-owner@example.test");
    const member = await addMember(owner, "reads-auto-member@example.test", "member");
    const board = (await ok("/api/boards", { method: "POST", as: owner, body: { name: "B" } })).board.id;
    const col = (await ok(`/api/boards/${board}`, { as: owner })).board.columns[0].id;
    const task = (await ok("/api/tasks", { method: "POST", as: owner, body: { column_id: col, title: "t" } })).task.id;

    // The owner has a 1 h limit; the member none: the member's old timer keeps running.
    await ok("/api/settings", { method: "PATCH", as: owner, body: { auto_stop_hours: 1 } });
    await ok(`/api/tasks/${task}/timer/start`, { method: "POST", as: member });
    await age(member.id, 3);
    expect((await ok("/api/timer/active", { as: member })).active).toBeTruthy();
    expect((await entry(member.id))?.ended_at).toBeNull();

    // The member sets 2 h: the next request (a new identity) ends it at start + 2 h.
    await ok("/api/settings", { method: "PATCH", as: member, body: { auto_stop_hours: 2 } });
    expect((await ok("/api/timer/active", { as: member })).active).toBeNull();
    const e = await entry(member.id);
    expect(e?.duration_seconds).toBe(2 * 3600);
    expect(Date.parse(e!.ended_at!) - Date.parse(e!.started_at)).toBe(2 * 3_600_000);
  });

  it("caps a manual stop at the limit, over REST and MCP", async () => {
    const me = await register("reads-auto-stop@example.test");
    const key = await createApiKey(me);
    const board = (await ok("/api/boards", { method: "POST", as: me, body: { name: "B" } })).board.id;
    const col = (await ok(`/api/boards/${board}`, { as: me })).board.columns[0].id;
    const task = (await ok("/api/tasks", { method: "POST", as: me, body: { column_id: col, title: "t" } })).task.id;
    await ok("/api/settings", { method: "PATCH", as: me, body: { auto_stop_hours: 1 } });

    await ok(`/api/tasks/${task}/timer/start`, { method: "POST", as: me });
    await age(me.id, 0.5);
    await ok(`/api/tasks/${task}/timer/stop`, { method: "POST", as: me });
    expect((await entry(me.id))?.duration_seconds).toBeGreaterThanOrEqual(1799); // under the limit: as tracked

    await ok(`/api/tasks/${task}/timer/start`, { method: "POST", as: me });
    // Not past the limit when the request starts reading, so only the stop caps it:
    // age it to 1.5 h and stop over MCP.
    await age(me.id, 1.5);
    const r = await callTool(key, "stop_timer", { task_id: task });
    expect(r.isError).toBeFalsy();
    expect((await entry(me.id))?.duration_seconds).toBe(3600);
  });
});
