// One running timer per login, held by the database (migration 0024), not only by code:
// simultaneous starts (double click, Pomodoro + MCP + another tab) must leave exactly one
// open entry, and the migration must close duplicates that already exist.
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import migration from "../migrations/0024_one_running_timer.sql?raw";
import { openEntry, stopRunningForUser } from "../worker/routes/timer.ts";
import { type AccountData, api, callTool, createApiKey, seedAccount } from "./helpers.ts";

let A: AccountData;

const openEntries = async (userId: string) =>
  (
    await env.DB.prepare(
      "SELECT id, task_id, started_at FROM time_entries WHERE user_id = ? AND ended_at IS NULL",
    )
      .bind(userId)
      .all<{ id: string; task_id: string; started_at: string }>()
  ).results;

beforeAll(async () => {
  A = await seedAccount("timer-race");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in timer race tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("one running timer per login", () => {
  it("the database refuses a second open entry on the same task", async () => {
    await env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), A.taskId, A.owner.id, new Date().toISOString())
      .run();
    await expect(
      env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at) VALUES (?, ?, ?, ?)")
        .bind(crypto.randomUUID(), A.taskId, A.owner.id, new Date().toISOString())
        .run(),
    ).rejects.toThrow(/UNIQUE/);
    await env.DB.prepare("DELETE FROM time_entries WHERE user_id = ? AND ended_at IS NULL").bind(A.owner.id).run();
  });

  it("simultaneous starts over REST leave exactly one running timer", async () => {
    const tasks = [A.taskId, A.otherTaskId, A.taskId, A.otherTaskId, A.taskId, A.otherTaskId];
    const results = await Promise.all(
      tasks.map((t) => api(`/api/tasks/${t}/timer/start`, { method: "POST", as: A.owner })),
    );
    for (const r of results) expect([201, 409]).toContain(r.status);
    expect(results.some((r) => r.status === 201)).toBe(true);
    expect(await openEntries(A.owner.id)).toHaveLength(1);

    // Every closed entry has a sane end.
    const bad = await env.DB.prepare(
      "SELECT COUNT(*) n FROM time_entries WHERE user_id = ? AND ended_at IS NOT NULL AND (ended_at < started_at OR duration_seconds < 0)",
    )
      .bind(A.owner.id)
      .first<{ n: number }>();
    expect(bad?.n).toBe(0);
  });

  it("simultaneous starts over REST and MCP leave exactly one running timer", async () => {
    const key = await createApiKey(A.owner);
    await Promise.all([
      api(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner }),
      callTool(key, "start_timer", { task_id: A.otherTaskId }),
      api(`/api/tasks/${A.otherTaskId}/timer/start`, { method: "POST", as: A.owner }),
    ]);
    expect(await openEntries(A.owner.id)).toHaveLength(1);
  });

  it("simultaneous stops record a single end", async () => {
    const [open] = await openEntries(A.owner.id);
    const results = await Promise.all([
      api(`/api/tasks/${open.task_id}/timer/stop`, { method: "POST", as: A.owner }),
      api(`/api/tasks/${open.task_id}/timer/stop`, { method: "POST", as: A.owner }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const done = results.find((r) => r.status === 200)!.body.entry;
    const row = await env.DB.prepare("SELECT ended_at FROM time_entries WHERE id = ?")
      .bind(open.id)
      .first<{ ended_at: string }>();
    expect(row?.ended_at).toBe(done.ended_at);
  });
});

describe("same start twice (two Pomodoro auto-advances at once)", () => {
  it("keeps one entry and leaves no zero-length copy", async () => {
    const C = await seedAccount("timer-same-start");
    const now = new Date().toISOString();
    const [a, b] = await Promise.all([
      openEntry(env, C.owner.id, C.taskId, now),
      openEntry(env, C.owner.id, C.taskId, now),
    ]);
    expect(a.entry.id).toBe(b.entry.id);
    const all = await env.DB.prepare("SELECT COUNT(*) n FROM time_entries WHERE user_id = ? AND started_at = ?")
      .bind(C.owner.id, now)
      .first<{ n: number }>();
    expect(all?.n).toBe(1);
    // Stop-until-nothing loops terminate and leave nothing running.
    while (await stopRunningForUser(env, C.owner.id, new Date().toISOString())) {}
    expect(await openEntries(C.owner.id)).toHaveLength(0);
  });
});

describe("migration 0024", () => {
  it("closes existing duplicates at the next start and keeps the latest running", async () => {
    const B = await seedAccount("timer-dupes");
    await env.DB.prepare("DROP INDEX IF EXISTS idx_time_entries_one_running").run();
    await env.DB.prepare("DROP INDEX IF EXISTS idx_time_entries_one_running_per_task").run();
    const t0 = Date.parse("2026-11-01T09:00:00.000Z");
    const ids = ["dup-a", "dup-b", "dup-c"];
    for (const [i, id] of ids.entries()) {
      await env.DB.prepare("INSERT INTO time_entries (id, task_id, user_id, started_at) VALUES (?, ?, ?, ?)")
        .bind(id, B.taskId, B.owner.id, new Date(t0 + i * 600_000).toISOString())
        .run();
    }
    // Run the migration again: every statement, comments stripped.
    const statements = migration
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of statements) await env.DB.prepare(s).run();

    const rows = (
      await env.DB.prepare(
        "SELECT id, started_at, ended_at, duration_seconds FROM time_entries WHERE id IN ('dup-a','dup-b','dup-c') ORDER BY started_at",
      ).all<{ id: string; ended_at: string | null; duration_seconds: number | null }>()
    ).results;
    expect(rows.map((r) => [r.id, r.ended_at, r.duration_seconds])).toEqual([
      ["dup-a", new Date(t0 + 600_000).toISOString(), 600],
      ["dup-b", new Date(t0 + 1_200_000).toISOString(), 600],
      ["dup-c", null, null],
    ]);
    const idx = await env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_time_entries_one_running'",
    ).first<{ sql: string }>();
    expect(idx?.sql).toMatch(/UNIQUE/);
  });
});
