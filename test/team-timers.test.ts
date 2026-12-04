// Who is tracking now (GET /api/timer/team, MCP get_team_timers): the other logins of
// the account with a running timer, on boards the caller may see. Viewers see nobody;
// a narrowed member never learns about work on clients they cannot see; a private
// board stays private; the caller's own timer is not listed.
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type AccountData, addMember, api, callTool, createApiKey, ok, seedAccount, type Session } from "./helpers.ts";

let A: AccountData;
let member: Session;
let narrowed: Session;
let viewer: Session;

type Running = { user_id: string; task_id: string; elapsed_seconds: number }[];
const running = async (as: Session): Promise<Running> => (await ok("/api/timer/team", { as })).running;

beforeAll(async () => {
  A = await seedAccount("team-timers");
  member = await addMember(A.owner, "member-tt@example.test", "member");
  narrowed = await addMember(A.owner, "narrowed-tt@example.test", "member", { scope: "selected", clientIds: [A.clientId] });
  viewer = await addMember(A.owner, "viewer-tt@example.test", "viewer", { scope: "all" });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in team timer tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("who is tracking now", () => {
  it("is empty while nobody tracks", async () => {
    expect(await running(A.owner)).toEqual([]);
  });

  it("shows a colleague's timer to the others, not to the colleague", async () => {
    await ok(`/api/tasks/${A.otherTaskId}/timer/start`, { method: "POST", as: member });
    const seen = await running(A.owner);
    expect(seen).toHaveLength(1);
    expect(seen[0].user_id).toBe(member.id);
    expect(seen[0].task_id).toBe(A.otherTaskId);
    expect(await running(member)).toEqual([]); // own timer: GET /api/timer/active
  });

  it("a viewer sees nobody", async () => {
    expect(await running(viewer)).toEqual([]);
  });

  it("a member limited to one client does not see work on another client", async () => {
    // The timer above is on the other client's board.
    expect(await running(narrowed)).toEqual([]);
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner });
    const seen = await running(narrowed);
    expect(seen.map((r) => r.task_id)).toEqual([A.taskId]);
  });

  it("a private board's timers are shown to the owner only", async () => {
    await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { private: true } });
    expect(await running(member)).toEqual([]);
    await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { private: false } });
  });

  it("the same over MCP", async () => {
    const o = await callTool(await createApiKey(A.owner), "get_team_timers", {});
    expect(o.isError, o.text).toBe(false);
    expect(JSON.parse(o.text).running.some((r: { user_id: string }) => r.user_id === member.id)).toBe(true);
    const v = await callTool(await createApiKey(viewer, ["read"]), "get_team_timers", {});
    expect(v.isError, v.text).toBe(false);
    expect(JSON.parse(v.text).running).toEqual([]);
  });

  it("answers 401 without a session", async () => {
    expect((await api("/api/timer/team")).status).toBe(401);
  });
});

describe("forgotten timers", () => {
  it("a colleague's timer past their auto-stop limit is ended, not shown", async () => {
    // The member's timer from above is running; give them a 1 h limit and age it.
    await env.DB.prepare("INSERT INTO user_settings (user_id, auto_stop_hours) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET auto_stop_hours = 1")
      .bind(member.id)
      .run();
    await env.DB.prepare("UPDATE time_entries SET started_at = ? WHERE user_id = ? AND ended_at IS NULL")
      .bind(new Date(Date.now() - 3 * 3_600_000).toISOString(), member.id)
      .run();
    expect((await running(A.owner)).some((r) => r.user_id === member.id)).toBe(false);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ? AND ended_at IS NULL")
      .bind(member.id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});

describe("a solo account", () => {
  it("has nobody else", async () => {
    const solo = await seedAccount("team-timers-solo");
    await ok(`/api/tasks/${solo.taskId}/timer/start`, { method: "POST", as: solo.owner });
    expect(await running(solo.owner)).toEqual([]);
  });
});
