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
