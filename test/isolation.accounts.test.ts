// Account isolation over the REST API: a signed-in user of account B must not
// read, change or even detect any data of account A. Every route that takes an
// id answers 404 for another account's resource, and nothing in A changes.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { api, type AccountData, seedAccount, seedAnthropicKey, snapshot } from "./helpers.ts";
import { capturedEmails } from "../worker/lib/email.ts";
import { unsubscribeToken } from "../worker/lib/notifications.ts";

let A: AccountData;
let B: AccountData;
let before: Record<string, unknown>;
let aSessionId: string;

beforeAll(async () => {
  A = await seedAccount("a");
  B = await seedAccount("b");
  // B gets a (fake) key so the voice routes get past the "no key" check and
  // reach the ownership check. Any outbound call would mean a missed check.
  await seedAnthropicKey(B.owner.id);
  aSessionId = (await env.DB.prepare("SELECT id FROM sessions WHERE user_id = ? LIMIT 1").bind(A.owner.id).first<{ id: string }>())!.id;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in isolation tests");
  });
  // A's client has a link, so rotate and revoke have something to hit.
  await api(`/api/clients/${A.clientId}/link`, { method: "PUT", as: A.owner, body: {} });
  before = await snapshot(A.owner.id);
});

afterAll(() => {
  vi.restoreAllMocks();
});

type Probe = [label: string, method: string, path: () => string, body?: () => unknown];

// Every id-taking route in worker/index.ts, aimed at account A's resources.
// B uses its OWN ids wherever a second id is needed, so only A's id is foreign.
const probes: Probe[] = [
  ["read board", "GET", () => `/api/boards/${A.boardId}`],
  ["rename board", "PATCH", () => `/api/boards/${A.boardId}`, () => ({ name: "pwned" })],
  ["set a budget on a board", "PATCH", () => `/api/boards/${A.boardId}`, () => ({ budget: { kind: "hours", hours: 1 } })],
  ["set a budget on a client", "PATCH", () => `/api/clients/${A.clientId}`, () => ({ budget: { kind: "hours", hours: 1 } })],
  ["delete board", "DELETE", () => `/api/boards/${A.boardId}`],
  ["reorder columns", "PUT", () => `/api/boards/${A.boardId}/columns/order`, () => ({ column_ids: [A.columnId] })],
  ["add column to board", "POST", () => "/api/columns", () => ({ board_id: A.boardId, name: "pwned" })],
  ["rename column", "PATCH", () => `/api/columns/${A.columnId}`, () => ({ name: "pwned" })],
  ["delete column", "DELETE", () => `/api/columns/${A.columnId}`],
  ["add task to column", "POST", () => "/api/tasks", () => ({ column_id: A.columnId, title: "pwned" })],
  ["read task", "GET", () => `/api/tasks/${A.taskId}`],
  ["edit task", "PATCH", () => `/api/tasks/${A.taskId}`, () => ({ title: "pwned" })],
  ["delete task", "DELETE", () => `/api/tasks/${A.taskId}`],
  ["move task into own column", "PATCH", () => `/api/tasks/${A.taskId}/move`, () => ({ column_id: B.columnId })],
  ["move own task into column", "PATCH", () => `/api/tasks/${B.taskId}/move`, () => ({ column_id: A.columnId })],
  ["start timer", "POST", () => `/api/tasks/${A.taskId}/timer/start`],
  ["stop timer", "POST", () => `/api/tasks/${A.taskId}/timer/stop`],
  ["list time entries", "GET", () => `/api/tasks/${A.taskId}/time-entries`],
  [
    "add time entry",
    "POST",
    () => `/api/tasks/${A.taskId}/time-entries`,
    () => ({ started_at: "2026-11-03T09:00:00.000Z", ended_at: "2026-11-03T10:00:00.000Z" }),
  ],
  ["edit time entry", "PATCH", () => `/api/time-entries/${A.entryId}`, () => ({ ended_at: "2026-11-02T12:00:00.000Z" })],
  ["delete time entry", "DELETE", () => `/api/time-entries/${A.entryId}`],
  ["add checklist item", "POST", () => `/api/tasks/${A.taskId}/checklist`, () => ({ text: "pwned" })],
  ["reorder checklist", "PUT", () => `/api/tasks/${A.taskId}/checklist/order`, () => ({ item_ids: [A.checklistItemId] })],
  ["edit checklist item", "PATCH", () => `/api/checklist/${A.checklistItemId}`, () => ({ done: true })],
  ["delete checklist item", "DELETE", () => `/api/checklist/${A.checklistItemId}`],
  ["edit client", "PATCH", () => `/api/clients/${A.clientId}`, () => ({ rate_minor: 1 })],
  ["delete client", "DELETE", () => `/api/clients/${A.clientId}`],
  ["read client link", "GET", () => `/api/clients/${A.clientId}/link`],
  ["create client link", "PUT", () => `/api/clients/${A.clientId}/link`, () => ({ show_money: true })],
  ["rotate client link", "POST", () => `/api/clients/${A.clientId}/link/rotate`],
  ["revoke client link", "DELETE", () => `/api/clients/${A.clientId}/link`],
  ["create board for client", "POST", () => "/api/boards", () => ({ name: "pwned", client_id: A.clientId })],
  ["link own board to client", "PATCH", () => `/api/boards/${B.boardId}`, () => ({ client_id: A.clientId })],
  ["start Pomodoro on task", "POST", () => "/api/pomodoro/start", () => ({ task_id: A.taskId })],
  ["people of another account's board", "GET", () => `/api/account/people?board_id=${A.boardId}`],
  ["assign A's task", "PATCH", () => `/api/tasks/${A.taskId}`, () => ({ assignee_id: B.owner.id })],
  ["link A's task", "POST", () => `/api/tasks/${A.taskId}/links`, () => ({ task_id: B.taskId, relation_type: "related" })],
  ["link own task to A's", "POST", () => `/api/tasks/${B.taskId}/links`, () => ({ task_id: A.taskId, relation_type: "blocks" })],
  ["unlink A's task", "DELETE", () => `/api/tasks/${A.taskId}/links?task_id=${B.taskId}`],
  ["unlink own task from A's", "DELETE", () => `/api/tasks/${B.taskId}/links?task_id=${A.taskId}`],
  ["discard voice note", "POST", () => `/api/voice-notes/${A.voiceNoteId}/discard`],
  ["sign out A's session", "DELETE", () => `/api/account/sessions/${aSessionId}`],
  ["structure voice note", "POST", () => `/api/voice-notes/${A.voiceNoteId}/structure`, () => ({ board_id: B.boardId })],
  [
    "apply voice note",
    "POST",
    () => `/api/voice-notes/${A.voiceNoteId}/apply`,
    () => ({ new_tasks: [{ title: "pwned", column_id: B.columnId }] }),
  ],
];

describe("another account's resources answer 404", () => {
  it.each(probes)("%s", async (_label, method, path, body) => {
    const r = await api(path(), { method, as: B.owner, body: body?.() });
    expect(r.status, r.text).toBe(404);
    // The router's own 404 means the probe hit no route at all (a typo in the
    // test), and "turned off" means the voice check stopped it first; neither
    // proves the ownership check.
    expect(r.body.error, "probe did not reach the handler").not.toBe("Not found");
    expect(r.body.error).not.toMatch(/turned off/i);
    expect(r.text).not.toContain(A.marker);
  });

  it("assigning A's owner to an own task is refused like any unknown id", async () => {
    const r = await api(`/api/tasks/${B.taskId}`, { method: "PATCH", as: B.owner, body: { assignee_id: A.owner.id } });
    const unknown = await api(`/api/tasks/${B.taskId}`, { method: "PATCH", as: B.owner, body: { assignee_id: crypto.randomUUID() } });
    expect(r.status).toBe(400);
    expect(r.body).toEqual(unknown.body);
  });

  it("left account A's data untouched", async () => {
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});

describe("email flows stay within the login", () => {
  it("resend and a reset request for A's address change nothing in A and mail only B", async () => {
    capturedEmails().length = 0;
    // B has not confirmed its address yet, and its sign-up link is past the cooldown.
    await env.DB.prepare("UPDATE users SET email_verified_at = NULL WHERE id = ?").bind(B.owner.id).run();
    await env.DB.prepare("UPDATE email_tokens SET created_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").bind(B.owner.id).run();
    const r = await api("/api/account/verify-email/resend", { method: "POST", as: B.owner });
    expect(r.status, r.text).toBe(200);
    expect(capturedEmails().map((m) => m.to)).toEqual([B.owner.email]);
    expect(r.text).not.toContain(A.marker);
    // Anyone may ask for a reset of any address; it changes nothing in A's data.
    const reset = await api("/api/auth/password-reset/request", { method: "POST", as: B.owner, body: { email: A.owner.email } });
    expect(reset.status).toBe(200);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});

describe("the landing's contact form touches no account", () => {
  it("a message (signed in or not) naming A's address mails only our inbox and changes nothing in A", async () => {
    capturedEmails().length = 0;
    const message = "Hello, a question about pricing please.";
    for (const as of [B.owner, null]) {
      const r = await api("/api/contact", { method: "POST", as, body: { email: A.owner.email, message } });
      expect(r.status, r.text).toBe(200);
      expect(r.body).toEqual({ ok: true });
      expect(r.text).not.toContain(A.marker);
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    expect(capturedEmails().map((m) => m.to)).toEqual(["hello@naykit.com", "hello@naykit.com"]);
    expect(capturedEmails().some((m) => m.text.includes(A.marker))).toBe(false);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});

describe("email preferences and unsubscribe stay within the login", () => {
  /** The one-click endpoint, posted cross-site with no cookie, as a mail provider does. */
  async function oneClick(token: string) {
    const res = await exports.default.fetch(
      new Request(`https://naykit.test/api/email/unsubscribe?t=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { Origin: "https://mail.example", "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "10.66.0.1" },
        body: "List-Unsubscribe=One-Click",
        redirect: "manual",
      }),
    );
    return { status: res.status, text: await res.text() };
  }
  const prefsOf = async (s: AccountData["owner"]) => (await api("/api/account/email-prefs", { as: s })).body.prefs;

  it("B's change of its own preferences leaves A's as they were", async () => {
    const aBefore = await prefsOf(A.owner);
    const r = await api("/api/account/email-prefs", { method: "PATCH", as: B.owner, body: { security_alerts: false, timer_hours: 11 } });
    expect(r.status, r.text).toBe(200);
    expect(await prefsOf(A.owner)).toEqual(aBefore);
  });

  it("B's own unsubscribe token cannot be turned into one for A", async () => {
    const aBefore = await prefsOf(A.owner);
    const bToken = await unsubscribeToken(env, B.owner.id, "timer_running");
    for (const forged of [bToken.replace(B.owner.id, A.owner.id), `timer.${A.owner.id}.${"A".repeat(43)}`, "garbage"]) {
      const r = await oneClick(forged);
      expect(r.status).toBe(400);
      expect(r.text).not.toContain(A.owner.email);
    }
    expect(await prefsOf(A.owner)).toEqual(aBefore);
    // B's real token changes B only.
    expect((await oneClick(bToken)).status).toBe(200);
    expect((await prefsOf(B.owner)).timer_running).toBe(false);
    expect(await prefsOf(A.owner)).toEqual(aBefore);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});

describe("lists and searches never include another account's data", () => {
  const year = "start=2026-01-01&end=2026-12-31";
  const reads: [string, () => string][] = [
    ["boards", () => "/api/boards"],
    ["clients", () => "/api/clients"],
    ["active timer", () => "/api/timer/active"],
    ["Pomodoro", () => "/api/pomodoro"],
    ["settings", () => "/api/settings"],
    ["members", () => "/api/account/members"],
    ["voice notes", () => "/api/voice-notes"],
    ["timesheet", () => `/api/timesheet?${year}`],
    ["timesheet filtered by A's client", () => `/api/timesheet?${year}&client_id=${A.clientId}`],
    ["timesheet filtered by A's owner", () => `/api/timesheet?${year}&user_id=${A.owner.id}`],
    ["timesheet CSV", () => `/api/timesheet/export?${year}`],
    ["timesheet CSV filtered by A's client", () => `/api/timesheet/export?${year}&client_id=${A.clientId}`],
    ["time CSV backup", () => "/api/time-entries/export"],
    ["own time entries", () => "/api/time-entries?start=2026-10-01&end=2026-12-31"],
    ["report", () => `/api/reports?${year}`],
    ["report filtered by A's client", () => `/api/reports?${year}&client_id=${A.clientId}`],
    ["OAuth grants", () => "/api/oauth/grants"],
    ["MCP activity", () => "/api/mcp/activity"],
    ["API keys", () => "/api/api-keys"],
    ["me", () => "/api/auth/me"],
    ["people", () => "/api/account/people"],
    ["team timers", () => "/api/timer/team"],
    ["people of own board", () => `/api/account/people?board_id=${B.boardId}`],
    ["tasks assigned to A's owner", () => `/api/tasks/search?assignee=${A.owner.id}`],
    ["tasks assigned to me", () => "/api/tasks/search?assignee=me"],
    ["account export", () => "/api/account/export"],
    ["deletion summary", () => "/api/account/deletion-summary"],
  ];

  it.each(reads)("%s", async (_label, path) => {
    const r = await api(path(), { as: B.owner });
    expect(r.status, r.text).toBe(200);
    expect(r.text).not.toContain(A.marker);
    expect(r.text).not.toContain(A.owner.email);
    expect(r.text).not.toContain(A.owner.id);
  });

  it("task search by another account's marker finds nothing", async () => {
    const r = await api(`/api/tasks/search?q=${encodeURIComponent(A.marker)}`, { as: B.owner });
    expect(r.status).toBe(200);
    expect(r.body.tasks).toEqual([]);
  });

  it("POST search (the app's) by another account's marker or board finds nothing", async () => {
    const byText = await api("/api/tasks/search", { method: "POST", as: B.owner, body: { q: A.marker } });
    expect(byText.status).toBe(200);
    expect(byText.body.tasks).toEqual([]);
    const byBoard = await api("/api/tasks/search", { method: "POST", as: B.owner, body: { q: "Task", board_id: A.boardId } });
    expect(JSON.stringify(byBoard.body)).not.toContain(A.marker);
  });

  it("task search scoped to another account's board finds nothing", async () => {
    const r = await api(`/api/tasks/search?q=Task&board_id=${A.boardId}`, { as: B.owner });
    expect(r.text).not.toContain(A.marker);
    if (r.status === 200) expect(r.body.tasks).toEqual([]);
  });
});

describe("sign-in methods (Continue with Google) stay within the login", () => {
  const googleOf = (userId: string) =>
    env.DB.prepare("SELECT subject, email FROM user_identities WHERE user_id = ? AND provider = 'google'").bind(userId).first();

  it("B neither sees nor disconnects A's Google sign-in", async () => {
    await env.DB.prepare("INSERT INTO user_identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)")
      .bind(`sub-${A.marker}`, A.owner.id, `g-${A.marker}@gmail.test`)
      .run();
    const aBefore = await googleOf(A.owner.id);

    const list = await api("/api/account/sign-in-methods", { as: B.owner });
    expect(list.status, list.text).toBe(200);
    expect(list.body.google).toBeNull();
    expect(list.text).not.toContain(A.marker);

    const del = await api("/api/account/sign-in-methods/google", { method: "DELETE", as: B.owner });
    expect(del.status, del.text).toBe(404);
    expect(del.body.error, "probe did not reach the handler").not.toBe("Not found");
    expect(del.text).not.toContain(A.marker);

    expect(await googleOf(A.owner.id)).toEqual(aBefore);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});
