// Parallel task timers (migration 0040):
// - Opt-in via PATCH /api/settings { parallel_timers: true } (default false).
// - When enabled, a user can run timers on multiple tasks simultaneously (same board,
//   different boards of the same client, or different clients) and stop them individually.
// - Overlapping intervals for the same (user, client) are deduplicated (counted once)
//   in Reports, Timesheet, Budgets, and Share links, and grouped in Timesheet days.
// - Different clients (and different users) are counted independently.
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addMember, api, seedAccount } from "./helpers.ts";

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in parallel timer tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("parallel task timers", () => {
  it("defaults to single-timer mode and allows multiple running timers when enabled", async () => {
    const A = await seedAccount("parallel-basic");

    // Default: parallel_timers is false
    const s0 = await api("/api/settings", { as: A.owner });
    expect(s0.status).toBe(200);
    expect(s0.body.parallel_timers).toBe(false);

    // In default mode, starting a second timer stops the first
    expect((await api(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner })).status).toBe(201);
    const start2 = await api(`/api/tasks/${A.otherTaskId}/timer/start`, { method: "POST", as: A.owner });
    expect(start2.status).toBe(201);
    expect(start2.body.stopped?.task_id).toBe(A.taskId);
    const act1 = await api("/api/timer/active", { as: A.owner });
    expect(act1.body.timers).toHaveLength(1);
    expect(act1.body.timers[0].task_id).toBe(A.otherTaskId);

    // Enable parallel_timers
    const s1 = await api("/api/settings", {
      method: "PATCH",
      as: A.owner,
      body: { parallel_timers: true },
    });
    expect(s1.status).toBe(200);
    expect(s1.body.parallel_timers).toBe(true);

    // Starting A.taskId now keeps A.otherTaskId running too
    const pStart = await api(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner });
    expect(pStart.status).toBe(201);
    expect(pStart.body.stopped).toBeNull();

    // GET /api/timer/active returns both running timers
    const act2 = await api("/api/timer/active", { as: A.owner });
    expect(act2.status).toBe(200);
    expect(act2.body.timers).toHaveLength(2);
    expect(new Set(act2.body.timers.map((t: { task_id: string }) => t.task_id))).toEqual(
      new Set([A.taskId, A.otherTaskId]),
    );

    // Create a second task on the same board to verify same-board parallel timers too
    const col0 = (await api(`/api/boards/${A.boardId}`, { as: A.owner })).body.board.columns[0].id;
    const sameBoardTask = (
      await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: col0, title: "Same board task" } })
    ).body.task;
    expect((await api(`/api/tasks/${sameBoardTask.id}/timer/start`, { method: "POST", as: A.owner })).status).toBe(201);

    // Board detail attaches running_entry to both tasks on the same board
    const boardRes = await api(`/api/boards/${A.boardId}`, { as: A.owner });
    const allTasks = boardRes.body.board.columns.flatMap((c: { tasks: { id: string; running_entry: unknown }[] }) => c.tasks);
    const runningTaskIds = allTasks.filter((t: { running_entry: unknown }) => t.running_entry !== null).map((t: { id: string }) => t.id);
    expect(new Set(runningTaskIds)).toEqual(new Set([A.taskId, sameBoardTask.id]));

    // Stop the same-board task first, leaving A.taskId and A.otherTaskId running
    expect((await api(`/api/tasks/${sameBoardTask.id}/timer/stop`, { method: "POST", as: A.owner })).status).toBe(200);

    // Stopping one task leaves the other running
    expect((await api(`/api/tasks/${A.taskId}/timer/stop`, { method: "POST", as: A.owner })).status).toBe(200);
    const act3 = await api("/api/timer/active", { as: A.owner });
    expect(act3.body.timers).toHaveLength(1);
    expect(act3.body.timers[0].task_id).toBe(A.otherTaskId);

    // Stop the second one
    expect((await api(`/api/tasks/${A.otherTaskId}/timer/stop`, { method: "POST", as: A.owner })).status).toBe(200);
    const act4 = await api("/api/timer/active", { as: A.owner });
    expect(act4.body.timers).toHaveLength(0);
    expect(act4.body.active).toBeNull();
  });

  it("deduplicates same-client overlaps in reports, timesheet, and budgets, while counting different clients separately", async () => {
    const A = await seedAccount("parallel-dedup");

    // Client A ($100/h) with 2 boards: Board A1 and Board A2 (plus budget 2h)
    const cA = (
      await api("/api/clients", {
        method: "POST",
        as: A.owner,
        body: { name: "Client A", rate_minor: 10000, currency: "USD" },
      })
    ).body.client;
    expect(
      (
        await api(`/api/clients/${cA.id}`, {
          method: "PATCH",
          as: A.owner,
          body: { budget: { kind: "hours", hours: 2, period: "total" } },
        })
      ).status,
    ).toBe(200);
    const bA1 = (await api("/api/boards", { method: "POST", as: A.owner, body: { name: "Board A1", client_id: cA.id } })).body.board;
    const bA2 = (await api("/api/boards", { method: "POST", as: A.owner, body: { name: "Board A2", client_id: cA.id } })).body.board;
    const colA1 = (await api(`/api/boards/${bA1.id}`, { as: A.owner })).body.board.columns[0].id;
    const colA2 = (await api(`/api/boards/${bA2.id}`, { as: A.owner })).body.board.columns[0].id;
    const tA1 = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: colA1, title: "Task A1" } })).body.task;
    const tA2 = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: colA2, title: "Task A2" } })).body.task;

    // Client B ($200/h) with 1 board
    const cB = (
      await api("/api/clients", {
        method: "POST",
        as: A.owner,
        body: { name: "Client B", rate_minor: 20000, currency: "USD" },
      })
    ).body.client;
    const bB = (await api("/api/boards", { method: "POST", as: A.owner, body: { name: "Board B", client_id: cB.id } })).body.board;
    const colB = (await api(`/api/boards/${bB.id}`, { as: A.owner })).body.board.columns[0].id;
    const tB = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: colB, title: "Task B" } })).body.task;

    // Log 10:00-11:00 on Task A1, Task A2 (both Client A), AND Task B (Client B)
    const day = "2026-12-10";
    const startIso = `${day}T10:00:00.000Z`;
    const endIso = `${day}T11:00:00.000Z`;
    for (const taskId of [tA1.id, tA2.id, tB.id]) {
      const r = await api(`/api/tasks/${taskId}/time-entries`, {
        method: "POST",
        as: A.owner,
        body: { started_at: startIso, ended_at: endIso },
      });
      expect(r.status).toBe(201);
    }

    // Reports:
    // - Client A: 1h (3600s), $100, overlap_seconds: 3600
    // - Client B: 1h (3600s), $200
    // - Total: 2h (7200s), $300
    const rep = await api(`/api/reports?start=${day}&end=${day}&tzOffset=0`, { as: A.owner });
    expect(rep.status).toBe(200);
    expect(rep.body.totals.seconds).toBe(7200);
    expect(rep.body.totals.overlap_seconds).toBe(3600);
    expect(rep.body.totals.amounts).toEqual([{ currency: "USD", amount_minor: 30000 }]);

    const rowA = rep.body.clients.find((c: { id: string }) => c.id === cA.id);
    const rowB = rep.body.clients.find((c: { id: string }) => c.id === cB.id);
    expect(rowA.seconds).toBe(3600);
    expect(rowA.overlap_seconds).toBe(3600);
    expect(rowA.amounts).toEqual([{ currency: "USD", amount_minor: 10000 }]);
    expect(rowB.seconds).toBe(3600);
    expect(rowB.overlap_seconds).toBeUndefined();
    expect(rowB.amounts).toEqual([{ currency: "USD", amount_minor: 20000 }]);

    // Client A budget (2h limit): spent should be 1h (3600s, ratio 0.5), NOT 2h!
    const budgetA = rep.body.budgets.find((b: { scope: string; id: string }) => b.scope === "client" && b.id === cA.id);
    expect(budgetA.spent).toBe(3600);
    expect(budgetA.ratio).toBe(0.5);

    // Timesheet:
    // - total_seconds: 7200, amounts: $300
    // - day.total_seconds: 7200
    // - day.parallel_groups has 1 group for Client A with both tasks and duration 3600
    const ts = await api(`/api/timesheet?start=${day}&end=${day}&tzOffset=0`, { as: A.owner });
    expect(ts.status).toBe(200);
    expect(ts.body.total_seconds).toBe(7200);
    expect(ts.body.amounts).toEqual([{ currency: "USD", amount_minor: 30000 }]);
    expect(ts.body.days).toHaveLength(1);
    expect(ts.body.days[0].total_seconds).toBe(7200);
    expect(ts.body.days[0].parallel_groups).toHaveLength(1);
    expect(ts.body.days[0].parallel_groups[0].client_id).toBe(cA.id);
    expect(ts.body.days[0].parallel_groups[0].duration_seconds).toBe(3600);
    expect(ts.body.days[0].parallel_groups[0].tasks).toHaveLength(2);
  });

  it("counts two different people working simultaneously on the same client separately", async () => {
    const A = await seedAccount("parallel-team");
    const member = await addMember(A.owner, "parallel-member@example.test", "member");

    const cA = (
      await api("/api/clients", {
        method: "POST",
        as: A.owner,
        body: { name: "Shared Client", rate_minor: 10000, currency: "USD" },
      })
    ).body.client;
    const bA = (await api("/api/boards", { method: "POST", as: A.owner, body: { name: "Shared Board", client_id: cA.id } })).body.board;
    const colA = (await api(`/api/boards/${bA.id}`, { as: A.owner })).body.board.columns[0].id;
    const t1 = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: colA, title: "Owner task" } })).body.task;
    const t2 = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: colA, title: "Member task" } })).body.task;

    const day = "2026-12-11";
    const startIso = `${day}T10:00:00.000Z`;
    const endIso = `${day}T11:00:00.000Z`;

    expect((await api(`/api/tasks/${t1.id}/time-entries`, { method: "POST", as: A.owner, body: { started_at: startIso, ended_at: endIso } })).status).toBe(201);
    expect((await api(`/api/tasks/${t2.id}/time-entries`, { method: "POST", as: member, body: { started_at: startIso, ended_at: endIso } })).status).toBe(201);

    const rep = await api(`/api/reports?start=${day}&end=${day}&tzOffset=0`, { as: A.owner });
    expect(rep.status).toBe(200);
    const rowA = rep.body.clients.find((c: { id: string }) => c.id === cA.id);
    // 2 different people * 1h each = 2h (7200s), $200
    expect(rowA.seconds).toBe(7200);
    expect(rowA.amounts).toEqual([{ currency: "USD", amount_minor: 20000 }]);
  });

  it("auto-stops all expired parallel timers", async () => {
    const A = await seedAccount("parallel-autostop");
    await api("/api/settings", {
      method: "PATCH",
      as: A.owner,
      body: { parallel_timers: true, auto_stop_hours: 2 },
    });

    const fourHoursAgo = new Date(Date.now() - 4 * 3_600_000).toISOString();
    await env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), A.taskId, A.owner.id, fourHoursAgo)
      .run();
    await env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), A.otherTaskId, A.owner.id, fourHoursAgo)
      .run();

    const act = await api("/api/timer/active", { as: A.owner });
    expect(act.status).toBe(200);
    expect(act.body.timers).toHaveLength(0);

    const openCount = await env.DB.prepare(
      "SELECT COUNT(*) n FROM time_entries WHERE user_id = ? AND ended_at IS NULL",
    )
      .bind(A.owner.id)
      .first<{ n: number }>();
    expect(openCount?.n).toBe(0);
  });

  it("caps simultaneous parallel timers at 10 per user", async () => {
    const A = await seedAccount("parallel-cap");
    await api("/api/settings", { method: "PATCH", as: A.owner, body: { parallel_timers: true } });
    const col0 = (await api(`/api/boards/${A.boardId}`, { as: A.owner })).body.board.columns[0].id;
    const taskIds: string[] = [];
    for (let i = 0; i < 11; i++) {
      const t = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: col0, title: `Cap ${i}` } })).body.task;
      taskIds.push(t.id);
    }
    for (let i = 0; i < 10; i++) {
      expect((await api(`/api/tasks/${taskIds[i]}/timer/start`, { method: "POST", as: A.owner })).status).toBe(201);
    }
    const eleventh = await api(`/api/tasks/${taskIds[10]}/timer/start`, { method: "POST", as: A.owner });
    expect(eleventh.status).toBe(409);
  });

  it("omits session timestamps from parallel_groups for viewers, keeps midnight sums consistent, and ignores 0s entries", async () => {
    const A = await seedAccount("parallel-edge");
    const cA = (await api("/api/clients", { method: "POST", as: A.owner, body: { name: "Edge Client" } })).body.client;
    const viewer = await addMember(A.owner, "parallel-viewer@example.test", "viewer");
    await api(`/api/account/members/${viewer.id}`, {
      method: "PATCH",
      as: A.owner,
      body: { viewer_scope: "all" },
    });

    const b1 = (await api("/api/boards", { method: "POST", as: A.owner, body: { name: "Edge B1", client_id: cA.id } })).body.board;
    const col1 = (await api(`/api/boards/${b1.id}`, { as: A.owner })).body.board.columns[0].id;
    const t1 = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: col1, title: "Late" } })).body.task;
    const t2 = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: col1, title: "Midnight" } })).body.task;
    const t3 = (await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: col1, title: "Zero" } })).body.task;

    // Midnight-crossing overlap: Day 1 23:30-00:30 (1h) + Day 2 00:00-01:00 (1h) => union 1.5h (5400s)
    expect((await api(`/api/tasks/${t1.id}/time-entries`, { method: "POST", as: A.owner, body: { started_at: "2026-12-12T23:30:00.000Z", ended_at: "2026-12-13T00:30:00.000Z" } })).status).toBe(201);
    expect((await api(`/api/tasks/${t2.id}/time-entries`, { method: "POST", as: A.owner, body: { started_at: "2026-12-13T00:00:00.000Z", ended_at: "2026-12-13T01:00:00.000Z" } })).status).toBe(201);
    // 0-second entry on another day alongside a 1h entry must not trigger a parallel group
    expect((await api(`/api/tasks/${t1.id}/time-entries`, { method: "POST", as: A.owner, body: { started_at: "2026-12-14T10:00:00.000Z", ended_at: "2026-12-14T11:00:00.000Z" } })).status).toBe(201);
    await env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), t3.id, A.owner.id, "2026-12-14T10:00:00.000Z", "2026-12-14T10:00:00.000Z", 0)
      .run();

    const ownerTs = await api("/api/timesheet?start=2026-12-12&end=2026-12-14&tzOffset=0", { as: A.owner });
    expect(ownerTs.status).toBe(200);
    expect(ownerTs.body.total_seconds).toBe(5400 + 3600);
    const sumDays = ownerTs.body.days.reduce((s: number, d: { total_seconds: number }) => s + d.total_seconds, 0);
    expect(sumDays).toBe(ownerTs.body.total_seconds);
    const day14 = ownerTs.body.days.find((d: { date: string }) => d.date === "2026-12-14");
    expect(day14.parallel_groups).toBeUndefined();

    // Viewer sees parallel group duration/tasks but NOT started_at/ended_at timestamps
    const viewerTs = await api("/api/timesheet?start=2026-12-12&end=2026-12-13&tzOffset=0", { as: viewer });
    expect(viewerTs.status).toBe(200);
    const day12 = viewerTs.body.days.find((d: { date: string }) => d.date === "2026-12-12");
    expect(day12.parallel_groups).toHaveLength(1);
    expect(day12.parallel_groups[0].duration_seconds).toBe(5400);
    expect(day12.parallel_groups[0].started_at).toBeUndefined();
    expect(day12.parallel_groups[0].ended_at).toBeUndefined();
  });

  it("stops only the out-of-scope parallel timer when one board turns private", async () => {
    const A = await seedAccount("parallel-scope");
    const member = await addMember(A.owner, "parallel-scope-m@example.test", "member");
    await api("/api/settings", { method: "PATCH", as: member, body: { parallel_timers: true } });

    expect((await api(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: member })).status).toBe(201);
    expect((await api(`/api/tasks/${A.otherTaskId}/timer/start`, { method: "POST", as: member })).status).toBe(201);

    // Turn A.boardId private -> member's timer on A.taskId must stop, while A.otherTaskId stays running
    expect((await api(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { private: true } })).status).toBe(200);

    const active = await api("/api/timer/active", { as: member });
    expect(active.status).toBe(200);
    expect(active.body.timers).toHaveLength(1);
    expect(active.body.timers[0].task_id).toBe(A.otherTaskId);
  });
});
