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

  it("members learn who is on which task, not since when; the owner gets the time too", async () => {
    // The owner tracks now, so the member has a colleague to see.
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner });
    try {
      const forMember = (await ok("/api/timer/team", { as: member })).running;
      const ownerRow = forMember.find((r: { user_id: string }) => r.user_id === A.owner.id);
      expect(ownerRow).toBeTruthy();
      expect(ownerRow).not.toHaveProperty("started_at");
      expect(ownerRow).not.toHaveProperty("elapsed_seconds");
      expect(ownerRow).not.toHaveProperty("entry_id");
      const key = await createApiKey(member, ["read"]);
      const viaMcp = await callTool(key, "get_team_timers", {});
      expect(viaMcp.text).not.toMatch(/started_at|elapsed_seconds|entry_id/);
      // Nor through the task's time log (REST, MCP get_task) or the timesheet's in progress.
      const log = await ok(`/api/tasks/${A.taskId}/time-entries`, { as: member });
      expect(log.entries.some((e: { ended_at: string | null; user_id: string }) => e.ended_at === null && e.user_id === A.owner.id)).toBe(false);
      expect((await callTool(key, "get_task", { task_id: A.taskId })).text).not.toMatch(new RegExp(`"user_id":"${A.owner.id}","started_at":"[^"]+","ended_at":null`));
      await env.DB.prepare("UPDATE time_entries SET started_at = ? WHERE user_id = ? AND ended_at IS NULL")
        .bind(new Date(Date.now() - 3600_000).toISOString(), A.owner.id)
        .run();
      const ts = await ok("/api/timesheet?start=2026-01-01&end=2026-12-31", { as: member });
      expect(ts.in_progress_seconds ?? 0).toBeLessThan(3000);
      // The owner gets start and elapsed time (and colleagues' open entries, tested below).
      const forOwner = (await ok("/api/timer/team", { as: A.owner })).running;
      expect(forOwner[0]).toHaveProperty("elapsed_seconds");
      expect(forOwner[0]).toHaveProperty("started_at");
    } finally {
      await ok(`/api/tasks/${A.taskId}/timer/stop`, { method: "POST", as: A.owner });
    }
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

describe("the owner's switch: members see what colleagues are working on", () => {
  const NOV = "start=2026-11-01&end=2026-11-30";
  const setSwitch = (on: boolean) =>
    ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_activity: on } });

  it("is on by default and the owner sees it in settings", async () => {
    const s = await ok("/api/settings", { as: A.owner });
    expect(s.members_see_activity).toBe(true);
    expect("members_see_activity" in (await ok("/api/settings", { as: member }))).toBe(false); // only the owner sees the switch
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner });
    expect((await running(member)).some((r) => r.user_id === A.owner.id)).toBe(true);
    expect((await ok(`/api/timesheet?${NOV}`, { as: member })).people.length).toBeGreaterThan(1);
    expect((await ok(`/api/reports?${NOV}`, { as: member })).people.length).toBeGreaterThan(1);
  });

  it("off: members see no one's timer and no per-person hours, the owner still does", async () => {
    await setSwitch(false);
    try {
      expect(await running(member)).toEqual([]);
      expect(await running(narrowed)).toEqual([]);
      expect((await ok(`/api/timesheet?${NOV}`, { as: member })).people).toEqual([]);
      expect((await ok(`/api/reports?${NOV}`, { as: member })).people).toEqual([]);
      // A person filter is ignored for them: it must not narrow the report to a colleague.
      const filtered = await ok(`/api/timesheet?${NOV}&user_id=${A.owner.id}`, { as: member });
      const all = await ok(`/api/timesheet?${NOV}`, { as: member });
      expect(filtered.total_seconds).toBe(all.total_seconds);
      // The per-task log, the in-progress figure and the backup CSV must not give colleagues away either.
      const log = await ok(`/api/tasks/${A.taskId}/time-entries`, { as: member });
      expect(log.entries.every((e: { user_id: string }) => e.user_id === member.id)).toBe(true);
      const sheet = await ok(`/api/timesheet?${NOV}`, { as: member });
      expect(sheet.in_progress_seconds).toBe(0); // the owner's running timer is not counted for them
      const mt = await callTool(await createApiKey(member), "get_task", { task_id: A.taskId });
      expect(mt.isError, mt.text).toBe(false);
      expect(mt.text).not.toContain(A.owner.id);
      const lines = async (as: Session) => String((await api("/api/time-entries/export", { as })).text).trim().split(/\r?\n/).length;
      expect(await lines(member)).toBeLessThan(await lines(A.owner)); // the member's file leaves colleagues' entries out
      const m = await callTool(await createApiKey(member), "get_team_timers", {});
      expect(JSON.parse(m.text).running).toEqual([]);
      // The owner is unaffected.
      await ok(`/api/tasks/${A.otherTaskId}/timer/start`, { method: "POST", as: member });
      expect((await running(A.owner)).some((r) => r.user_id === member.id)).toBe(true);
      expect((await ok(`/api/reports?${NOV}`, { as: A.owner })).people.length).toBeGreaterThan(1);
    } finally {
      await setSwitch(true);
    }
  });

  it("only the owner can change it, and it must be a boolean", async () => {
    expect((await api("/api/settings", { method: "PATCH", as: member, body: { members_see_activity: false } })).status).toBe(403);
    expect((await api("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_activity: "no" } })).status).toBe(400);
  });
});

describe("a solo account", () => {
  it("has nobody else", async () => {
    const solo = await seedAccount("team-timers-solo");
    await ok(`/api/tasks/${solo.taskId}/timer/start`, { method: "POST", as: solo.owner });
    expect(await running(solo.owner)).toEqual([]);
  });
});

describe("switched off (TEAM_ACTIVITY unset, as in production until its legal review)", () => {
  it("hides who is tracking and People in the report, and says so to the app", async () => {
    const { toolNames } = await import("./helpers.ts");
    const key = await createApiKey(A.owner, ["read"]);
    // The owner's own timer (left by an earlier test) would count as in progress for them.
    const mine = (await ok("/api/timer/active", { as: A.owner })).active;
    if (mine) await ok(`/api/tasks/${mine.task_id}/timer/stop`, { method: "POST", as: A.owner });
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: member });
    const saved = env.TEAM_ACTIVITY;
    (env as { TEAM_ACTIVITY?: string }).TEAM_ACTIVITY = undefined;
    try {
      const r = await api("/api/timer/team", { as: A.owner });
      expect(r.status).toBe(404);
      expect(await toolNames(key)).not.toContain("get_team_timers");
      const called = await callTool(key, "get_team_timers", {});
      expect(called.isError).toBe(true);
      const report = await ok("/api/reports?start=2026-01-01&end=2026-12-31", { as: A.owner });
      expect(report.people).toEqual([]);
      expect((await ok("/api/auth/me", { as: A.owner })).user.team_activity).toBeUndefined();
      // The task's time log and MCP get_task show no colleague's running entry...
      const log = await ok(`/api/tasks/${A.taskId}/time-entries`, { as: A.owner });
      expect(log.entries.some((e: { ended_at: string | null; user_id: string }) => e.ended_at === null && e.user_id !== A.owner.id)).toBe(false);
      const viaMcp = await callTool(key, "get_task", { task_id: A.taskId });
      // Any object in the answer that is the member's open entry (finished ones may appear).
      const openOfMember = (v: unknown): boolean =>
        Array.isArray(v)
          ? v.some(openOfMember)
          : !!v && typeof v === "object" &&
            (((v as { user_id?: string; ended_at?: unknown }).user_id === member.id && (v as { ended_at?: unknown }).ended_at === null) ||
              Object.values(v).some(openOfMember));
      expect(openOfMember(JSON.parse(viaMcp.text))).toBe(false);
      // ...nor does the account export...
      const exported = await api("/api/account/export", { as: A.owner });
      const entries = (JSON.parse(exported.text).time_entries ?? []) as { user_id: string; ended_at: string | null }[];
      expect(entries.some((e) => e.ended_at === null && e.user_id === member.id)).toBe(false);
      // ...and the timesheet does not count it as in progress.
      const ts = await ok("/api/timesheet?start=2026-01-01&end=2026-12-31", { as: A.owner });
      expect(ts.in_progress_seconds ?? 0).toBe(0);
      // The member still sees their own running entry.
      const own = await ok(`/api/tasks/${A.taskId}/time-entries`, { as: member });
      expect(own.entries.some((e: { ended_at: string | null; user_id: string }) => e.ended_at === null && e.user_id === member.id)).toBe(true);
    } finally {
      (env as { TEAM_ACTIVITY?: string }).TEAM_ACTIVITY = saved;
      await ok(`/api/tasks/${A.taskId}/timer/stop`, { method: "POST", as: member });
    }
    expect((await ok("/api/timer/team", { as: A.owner })).running).toEqual([]);
    expect((await ok("/api/auth/me", { as: A.owner })).user.team_activity).toBe(true);
  });

  it("with the switch on, the owner sees a colleague's running entry in the task's time log", async () => {
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: member });
    const log = await ok(`/api/tasks/${A.taskId}/time-entries`, { as: A.owner });
    expect(log.entries.some((e: { ended_at: string | null; user_id: string }) => e.ended_at === null && e.user_id === member.id)).toBe(true);
    await ok(`/api/tasks/${A.taskId}/timer/stop`, { method: "POST", as: member });
  });
});
