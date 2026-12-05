// One database serves every account: sizes and write rates are capped so one account
// cannot fill it. Task descriptions: MAX_DESCRIPTION characters on every way in (REST,
// MCP, voice); a voice note's audio_url: a short http(s) link; REST writes: 120 a
// minute per login.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_DESCRIPTION } from "../worker/routes/tasks.ts";
import { api, callTool, createApiKey, ok, seedAccount, seedAnthropicKey } from "./helpers.ts";

describe("task description length", () => {
  it("is capped on create and update over REST, and over MCP (one and bulk)", async () => {
    const A = await seedAccount("limits-desc");
    const max = "x".repeat(MAX_DESCRIPTION);
    const over = max + "x";

    expect((await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: "max", description: max } })).status).toBe(201);
    expect((await api("/api/tasks", { method: "POST", as: A.owner, body: { column_id: A.columnId, title: "over", description: over } })).status).toBe(400);
    expect((await api(`/api/tasks/${A.taskId}`, { method: "PATCH", as: A.owner, body: { description: over } })).status).toBe(400);

    const key = await createApiKey(A.owner);
    expect((await callTool(key, "create_task", { board_id: A.boardId, title: "over", description: over })).isError).toBe(true);
    expect((await callTool(key, "bulk_create_tasks", { board_id: A.boardId, tasks: [{ title: "ok" }, { title: "over", description: over }] })).isError).toBe(true);
    // Nothing of the refused bulk call was written.
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM tasks WHERE title IN ('ok', 'over')").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe("voice note audio_url", () => {
  it("accepts only a short http(s) link", async () => {
    const A = await seedAccount("limits-audio");
    await seedAnthropicKey(A.owner.id);
    await ok("/api/settings", { method: "PATCH", as: A.owner, body: { voice_enabled: true } });
    const post = (audio_url: string) => api("/api/voice-notes", { method: "POST", as: A.owner, body: { transcript: "t", audio_url } });
    expect((await post("javascript:alert(1)")).status).toBe(400);
    expect((await post(`https://x.example/${"a".repeat(2001)}`)).status).toBe(400);
    expect((await post("https://x.example/a.m4a")).status).toBe(201);
  });
});

describe("REST writes per login", () => {
  it("are limited per login; reads are not, nor are other logins", async () => {
    const A = await seedAccount("limits-rate");
    const B = await seedAccount("limits-rate-other");
    // Use up this login's budget at once (the window is a minute; 130 slow requests
    // could straddle its end), then one more write must be refused.
    const limiter = (env as unknown as { MCP_LIMITER: RateLimit }).MCP_LIMITER;
    for (let i = 0; i < 125; i++) await limiter.limit({ key: `write:${A.owner.id}` });
    const r = await api(`/api/tasks/${A.taskId}`, { method: "PATCH", as: A.owner, body: { title: "one more" } });
    expect(r.status).toBe(429);
    expect((await api("/api/boards", { as: A.owner })).status).toBe(200);
    expect((await api(`/api/tasks/${B.taskId}`, { method: "PATCH", as: B.owner, body: { title: "other login" } })).status).toBe(200);
  });
});

describe("voice apply size", () => {
  it("takes at most 50 new tasks at once", async () => {
    const A = await seedAccount("limits-voice-apply");
    const tasks = Array.from({ length: 51 }, (_, i) => ({ title: `v${i}`, column_id: A.columnId }));
    const r = await api(`/api/voice-notes/${A.voiceNoteId}/apply`, { method: "POST", as: A.owner, body: { new_tasks: tasks } });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain("At most 50");
  });
});

describe("voice apply descriptions", () => {
  it("are capped like every other way a task is created, nothing written", async () => {
    const A = await seedAccount("limits-voice-desc");
    const r = await api(`/api/voice-notes/${A.voiceNoteId}/apply`, {
      method: "POST",
      as: A.owner,
      body: { new_tasks: [{ title: "fine", column_id: A.columnId }, { title: "huge", column_id: A.columnId, description: "x".repeat(MAX_DESCRIPTION + 1) }] },
    });
    expect(r.status).toBe(400);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM tasks WHERE title IN ('fine', 'huge') AND origin_voice_note_id = ?")
      .bind(A.voiceNoteId)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe("the board snapshot sent to the model", () => {
  it("cuts long descriptions and the whole text", async () => {
    const { formatSnapshotForPrompt } = await import("../worker/lib/structuring.ts");
    const tasks = Array.from({ length: 400 }, (_, i) => ({ id: `t${i}`, title: `Task ${i}`, description: "d".repeat(5000), source: "manual" }));
    const text = formatSnapshotForPrompt({
      boards: [{ id: "b", name: "Board", columns: [{ id: "c", name: "Col", tasks }] }],
      links: [],
    } as never);
    expect(text.length).toBeLessThan(61_000);
    expect(text).toContain("(board truncated)");
    expect(text).not.toContain("d".repeat(301));
  });
});

describe("sign-in attempts per email", () => {
  it("are limited whatever the IP; another email is not affected", async () => {
    const { register, PASSWORD } = await import("./helpers.ts");
    const { allowLoginAttempt } = await import("../worker/ratelimit.ts");
    await register("limits-login@example.test");
    await register("limits-login-other@example.test");
    // One wrong guess from a fresh IP answers 401 as usual.
    expect((await api("/api/auth/login", { method: "POST", body: { email: "limits-login@example.test", password: "wrong password" } })).status).toBe(401);
    // Use up this email's budget at once (as guesses from many IPs would), then sign in.
    for (let i = 0; i < 10; i++) await allowLoginAttempt(env as never, "Limits-Login@example.test");
    expect((await api("/api/auth/login", { method: "POST", body: { email: "limits-login@example.test", password: PASSWORD } })).status).toBe(429);
    expect((await api("/api/auth/login", { method: "POST", body: { email: "limits-login-other@example.test", password: PASSWORD } })).status).toBe(200);
  });
});

describe("time entry bounds", () => {
  it("refuse entries before 2000, far in the future or longer than 7 days (REST and import)", async () => {
    const A = await seedAccount("limits-entry-bounds");
    const post = (started_at: string, ended_at: string) =>
      api(`/api/tasks/${A.taskId}/time-entries`, { method: "POST", as: A.owner, body: { started_at, ended_at } });
    expect((await post("1990-01-01T09:00:00Z", "1990-01-01T10:00:00Z")).status).toBe(400);
    expect((await post("2026-11-01T00:00:00Z", "2026-11-20T00:00:00Z")).status).toBe(400);
    const future = new Date(Date.now() + 3 * 86_400_000).toISOString();
    expect((await post(new Date(Date.now() + 2 * 86_400_000).toISOString(), future)).status).toBe(400);
    expect((await post("2026-11-03T09:00:00Z", "2026-11-03T11:00:00Z")).status).toBe(201);

    const board = (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board;
    const csv = `date,board,task,duration_seconds\n2026-11-20,${board.name},Huge,999999999999\n99999-01-01,${board.name},Far,3600\n`;
    const r = await api("/api/time-entries/import", { method: "POST", as: A.owner, body: { csv, dry_run: true } });
    expect(r.status).toBe(200);
    expect(r.body.problems.length).toBe(2);
  });
});

describe("CSV import size", () => {
  it("refuses a file that would create more than 500 new tasks", async () => {
    const A = await seedAccount("limits-import-tasks");
    const board = (await ok(`/api/boards/${A.boardId}`, { as: A.owner })).board;
    const lines = Array.from({ length: 501 }, (_, i) => `2026-11-20,${board.name},Imported ${i},60`);
    const csv = `date,board,task,duration_seconds\n${lines.join("\n")}\n`;
    const r = await api("/api/time-entries/import", { method: "POST", as: A.owner, body: { csv } });
    expect(r.status).toBe(413);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM tasks WHERE title LIKE 'Imported %'").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe("a running timer", () => {
  it("cannot be backdated past 7 days, and a stop never records more than 7 days", async () => {
    const A = await seedAccount("limits-backdate");
    const started = await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner });
    const id = started.entry.id as string;
    const r = await api(`/api/time-entries/${id}`, { method: "PATCH", as: A.owner, body: { started_at: "2000-01-01T00:00:00Z" } });
    expect(r.status).toBe(400);
    // A forgotten timer (no auto-stop): stopping caps it at 7 days.
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    await env.DB.prepare("UPDATE time_entries SET started_at = ? WHERE id = ?").bind(old, id).run();
    const stopped = await ok(`/api/tasks/${A.taskId}/timer/stop`, { method: "POST", as: A.owner });
    expect(stopped.entry.duration_seconds).toBe(7 * 24 * 3600);
  });
});

describe("search", () => {
  it("does not tell the account's other devices to reload", async () => {
    const { exports } = await import("cloudflare:workers");
    const { BASE, addMember } = await import("./helpers.ts");
    const A = await seedAccount("limits-search-notify");
    const member = await addMember(A.owner, "limits-search-member@example.test", "member");
    const res = await exports.default.fetch(
      new Request(`${BASE}/api/live?cid=s1`, { headers: { Upgrade: "websocket", Origin: BASE, cookie: member.cookie } }),
    );
    const ws = res.webSocket!;
    ws.accept();
    let pings = 0;
    ws.addEventListener("message", () => pings++);
    for (let i = 0; i < 3; i++) await ok("/api/tasks/search", { method: "POST", as: A.owner, body: { q: `Task ${i}` } });
    await new Promise((r) => setTimeout(r, 500));
    expect(pings).toBe(0);
    ws.close();
    expect((await api("/api/tasks/search", { method: "POST", as: A.owner, body: null })).status).toBe(400);
    expect((await api("/api/tasks/search", { method: "POST", as: A.owner, body: { q: "Task", limit: 1.5 } })).status).toBe(200);
  });
});
