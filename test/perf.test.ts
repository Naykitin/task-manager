// Performance fixes (audit 2026-12-05) that change observable behaviour.
import { describe, expect, it } from "vitest";
import { api, callTool, createApiKey, mcp, seedAccount } from "./helpers.ts";

describe("API responses", () => {
  it("are not stored in browser or proxy caches unless a handler says otherwise", async () => {
    const A = await seedAccount("perf-nostore");
    for (const path of ["/api/boards", `/api/boards/${A.boardId}`, "/api/auth/me"]) {
      const r = await api(path, { as: A.owner });
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    // An error answer too.
    expect((await api("/api/boards")).headers.get("cache-control")).toBe("no-store");
  });
});

describe("MCP results", () => {
  it("are compact JSON (indentation cost ~60% more bytes and tokens)", async () => {
    const A = await seedAccount("perf-mcp-compact");
    const key = await createApiKey(A.owner);
    const r = await callTool(key, "get_board", { board_id: A.boardId });
    expect(r.isError).toBeFalsy();
    const raw = await mcp(key, "tools/call", { name: "get_board", arguments: { board_id: A.boardId } });
    const text = raw.result.content[0].text as string;
    expect(text).not.toMatch(/\n\s+"/);
    expect(JSON.parse(text).board ?? JSON.parse(text)).toBeTruthy();
  });
});

describe("timesheet and report read entries login by login (short ranges)", () => {
  it("count every login of the account and nothing of another account", async () => {
    const { addMember, ok } = await import("./helpers.ts");
    const A = await seedAccount("perf-bylogin-a");
    const B = await seedAccount("perf-bylogin-b");
    const member = await addMember(A.owner, "perf-bylogin-member@example.test", "member");
    const day = "2026-10-07";
    const add = (as: typeof A.owner, taskId: string, from: string, to: string) =>
      ok(`/api/tasks/${taskId}/time-entries`, { method: "POST", as, body: { started_at: `${day}T${from}:00.000Z`, ended_at: `${day}T${to}:00.000Z` } });
    await add(A.owner, A.taskId, "08:00", "09:00"); // 1 h
    await add(member, A.taskId, "10:00", "12:00"); // 2 h
    await add(B.owner, B.taskId, "08:00", "12:00"); // 4 h, another account
    const ts = await ok(`/api/timesheet?start=${day}&end=${day}`, { as: A.owner });
    expect(ts.total_seconds).toBe(3 * 3600);
    const rep = await ok(`/api/reports?start=${day}&end=${day}`, { as: A.owner });
    expect(rep.totals.seconds).toBe(3 * 3600);
    // Per-person totals now come from the same rows.
    const secs = Object.fromEntries(ts.people.map((p: { user_id: string; duration_seconds: number }) => [p.user_id, p.duration_seconds]));
    expect(secs[A.owner.id]).toBe(3600);
    expect(secs[member.id]).toBe(7200);

    // Removing the member hands their hours to the owner: still counted.
    await ok(`/api/account/members/${member.id}`, { method: "DELETE", as: A.owner });
    const after = await ok(`/api/timesheet?start=${day}&end=${day}`, { as: A.owner });
    expect(after.total_seconds).toBe(3 * 3600);
  });
});
