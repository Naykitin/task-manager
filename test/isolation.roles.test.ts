// Roles inside one account (worker/permissions.ts): viewers write nothing and
// "selected" viewers see only their clients' boards; members edit content and
// track time but cannot manage the account, clients or other people's time;
// nobody but the owner sees money unless the owner allows it.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AccountData,
  addMember,
  api,
  ok,
  seedAccount,
  type Session,
  snapshot,
} from "./helpers.ts";

let A: AccountData;
let member: Session;
let viewerAll: Session;
let viewerSel: Session;
/** A finished time entry the member tracked on A.taskId. */
let memberEntryId: string;

beforeAll(async () => {
  A = await seedAccount("roles");
  member = await addMember(A.owner, "member-roles@example.test", "member");
  viewerAll = await addMember(A.owner, "viewer-all-roles@example.test", "viewer", { scope: "all" });
  viewerSel = await addMember(A.owner, "viewer-sel-roles@example.test", "viewer", {
    scope: "selected",
    clientIds: [A.clientId],
  });
  const e = await ok(`/api/tasks/${A.taskId}/time-entries`, {
    method: "POST",
    as: member,
    body: { started_at: "2026-11-04T09:00:00.000Z", ended_at: "2026-11-04T10:00:00.000Z" },
  });
  memberEntryId = e.entry.id;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in role tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

type Write = [label: string, method: string, path: () => string, body?: () => unknown];

/** Every content write in the account, aimed at resources the caller can see. */
const contentWrites: Write[] = [
  ["create board", "POST", () => "/api/boards", () => ({ name: "x" })],
  ["rename board", "PATCH", () => `/api/boards/${A.boardId}`, () => ({ name: "x" })],
  ["delete board", "DELETE", () => `/api/boards/${A.boardId}`],
  ["reorder columns", "PUT", () => `/api/boards/${A.boardId}/columns/order`, () => ({ column_ids: [A.columnId] })],
  ["add column", "POST", () => "/api/columns", () => ({ board_id: A.boardId, name: "x" })],
  ["rename column", "PATCH", () => `/api/columns/${A.columnId}`, () => ({ name: "x" })],
  ["delete column", "DELETE", () => `/api/columns/${A.columnId}`],
  ["add task", "POST", () => "/api/tasks", () => ({ column_id: A.columnId, title: "x" })],
  ["edit task", "PATCH", () => `/api/tasks/${A.taskId}`, () => ({ title: "x" })],
  ["move task", "PATCH", () => `/api/tasks/${A.taskId}/move`, () => ({ column_id: A.columnId, position: 0 })],
  ["delete task", "DELETE", () => `/api/tasks/${A.taskId}`],
  ["add checklist item", "POST", () => `/api/tasks/${A.taskId}/checklist`, () => ({ text: "x" })],
  ["reorder checklist", "PUT", () => `/api/tasks/${A.taskId}/checklist/order`, () => ({ item_ids: [A.checklistItemId] })],
  ["tick checklist item", "PATCH", () => `/api/checklist/${A.checklistItemId}`, () => ({ done: true })],
  ["delete checklist item", "DELETE", () => `/api/checklist/${A.checklistItemId}`],
  ["start timer", "POST", () => `/api/tasks/${A.taskId}/timer/start`],
  [
    "add time entry",
    "POST",
    () => `/api/tasks/${A.taskId}/time-entries`,
    () => ({ started_at: "2026-11-05T09:00:00.000Z", ended_at: "2026-11-05T10:00:00.000Z" }),
  ],
  ["edit owner's time entry", "PATCH", () => `/api/time-entries/${A.entryId}`, () => ({ ended_at: "2026-11-02T11:00:00.000Z" })],
  ["delete owner's time entry", "DELETE", () => `/api/time-entries/${A.entryId}`],
  ["import time CSV", "POST", () => "/api/time-entries/import", () => ({ csv: "a,b\n1,2", dry_run: true })],
  ["create client", "POST", () => "/api/clients", () => ({ name: "x" })],
  ["edit client", "PATCH", () => `/api/clients/${A.clientId}`, () => ({ rate_minor: 1 })],
  ["delete client", "DELETE", () => `/api/clients/${A.clientId}`],
  ["read client link", "GET", () => `/api/clients/${A.clientId}/link`],
  ["create client link", "PUT", () => `/api/clients/${A.clientId}/link`, () => ({})],
  ["rotate client link", "POST", () => `/api/clients/${A.clientId}/link/rotate`],
  ["revoke client link", "DELETE", () => `/api/clients/${A.clientId}/link`],
  ["set a client budget", "PATCH", () => `/api/clients/${A.clientId}`, () => ({ budget: { kind: "hours", hours: 5 } })],
  ["set a board budget", "PATCH", () => `/api/boards/${A.boardId}`, () => ({ budget: { kind: "hours", hours: 5 } })],
  ["start Pomodoro", "POST", () => "/api/pomodoro/start", () => ({ task_id: A.taskId })],
  ["add member", "POST", () => "/api/account/members", () => ({ email: "x@example.test", password: "long enough pw" })],
  ["allow money for members", "PATCH", () => "/api/settings", () => ({ members_see_money: true })],
  ["hide colleagues' activity from members", "PATCH", () => "/api/settings", () => ({ members_see_activity: false })],
  ["turn Voice Inbox off", "PATCH", () => "/api/settings", () => ({ voice_enabled: false })],
  ["save Anthropic key", "PUT", () => "/api/settings/anthropic-key", () => ({ key: "sk-ant-xxxxxxxxxxxxxxxxxxxxxxxx" })],
  ["delete Anthropic key", "DELETE", () => "/api/settings/anthropic-key"],
  ["discard voice note", "POST", () => `/api/voice-notes/${A.voiceNoteId}/discard`],
  ["create voice note", "POST", () => "/api/voice-notes", () => ({ transcript: "x" })],
];

describe.each([
  ["viewer (all boards)", () => viewerAll],
  ["viewer (selected clients)", () => viewerSel],
])("%s writes nothing", (_name, who) => {
  it.each(contentWrites)("%s → 403", async (_label, method, path, body) => {
    const before = await snapshot(A.owner.id);
    const r = await api(path(), { method, as: who(), body: body?.() });
    expect(r.status, r.text).toBe(403);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });
});

describe("member", () => {
  const forbidden: Write[] = contentWrites.filter(([label]) =>
    [
      "delete board",
      "edit owner's time entry",
      "delete owner's time entry",
      "create client",
      "edit client",
      "delete client",
      "read client link",
      "create client link",
      "rotate client link",
      "revoke client link",
      "set a client budget",
      "set a board budget",
      "add member",
      "allow money for members",
      "turn Voice Inbox off",
      "save Anthropic key",
      "delete Anthropic key",
    ].includes(label),
  );

  it.each(forbidden)("%s → 403", async (_label, method, path, body) => {
    const before = await snapshot(A.owner.id);
    const r = await api(path(), { method, as: member, body: body?.() });
    expect(r.status, r.text).toBe(403);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it("edits content and own time", async () => {
    await ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: member, body: { title: `Task ${A.marker} edited` } });
    await ok(`/api/time-entries/${memberEntryId}`, {
      method: "PATCH",
      as: member,
      body: { ended_at: "2026-11-04T10:15:00.000Z" },
    });
  });

  it("does not see the owner's API keys or OAuth grants", async () => {
    const keys = await ok("/api/api-keys", { as: member });
    const grants = await ok("/api/oauth/grants", { as: member });
    expect(JSON.stringify(keys)).not.toContain(A.owner.id);
    expect(JSON.stringify(grants)).not.toContain(A.owner.id);
  });
});

describe("viewer with selected clients", () => {
  it("reads the board of an assigned client", async () => {
    expect((await api(`/api/boards/${A.boardId}`, { as: viewerSel })).status).toBe(200);
  });

  it.each([
    ["board of another client", () => A.otherBoardId],
    ["board without a client", () => A.defaultBoardId],
  ])("does not see the %s (404)", async (_l, id) => {
    const r = await api(`/api/boards/${id()}`, { as: viewerSel });
    expect(r.status).toBe(404);
  });

  it("lists only assigned boards and clients", async () => {
    const boards = await ok("/api/boards", { as: viewerSel });
    expect(boards.boards.map((b: { id: string }) => b.id)).toEqual([A.boardId]);
    const clients = await ok("/api/clients", { as: viewerSel });
    expect(clients.clients.map((c: { id: string }) => c.id)).toEqual([A.clientId]);
  });

  it.each([
    ["task search", (): string => `/api/tasks/search?q=${encodeURIComponent("Other task")}`, 200],
    ["a hidden task", (): string => `/api/tasks/${A.otherTaskId}`, 404],
    ["own time entries", (): string => "/api/time-entries?start=2026-10-01&end=2026-12-31", 200],
    ["time entries of a hidden task", (): string => `/api/tasks/${A.otherTaskId}/time-entries`, 404],
    ["timesheet", (): string => "/api/timesheet?start=2026-01-01&end=2026-12-31", 200],
    ["timesheet CSV", (): string => "/api/timesheet/export?start=2026-01-01&end=2026-12-31", 200],
    ["time CSV backup", (): string => "/api/time-entries/export", 200],
  ] as const)("%s does not reveal other clients' work", async (_l, path, status) => {
    const r = await api(path(), { as: viewerSel });
    expect(r.status, r.text).toBe(status);
    expect(r.text).not.toContain("Other task");
    expect(r.text).not.toContain("Other board");
    expect(r.text).not.toContain("Other client");
  });
});

// ---- Email preferences (per login, any role) -------------------------------

describe("email preferences belong to each login", () => {
  it.each([
    ["member", () => member],
    ["viewer (all)", () => viewerAll],
    ["viewer (selected)", () => viewerSel],
  ])("a %s reads and changes only their own", async (_l, who) => {
    const s = who();
    const ownerBefore = (await ok("/api/account/email-prefs", { as: A.owner })).prefs;
    const r = await ok("/api/account/email-prefs", { method: "PATCH", as: s, body: { security_alerts: false, timer_hours: 9 } });
    expect(r.prefs).toEqual({ security_alerts: false, timer_running: true, timer_hours: 9, onboarding_tips: false, budget_alerts: true });
    expect((await ok("/api/account/email-prefs", { as: A.owner })).prefs).toEqual(ownerBefore);
  });

  it("the owner's change does not reach a member", async () => {
    const before = (await ok("/api/account/email-prefs", { as: member })).prefs;
    await ok("/api/account/email-prefs", { method: "PATCH", as: A.owner, body: { timer_running: false } });
    expect((await ok("/api/account/email-prefs", { as: member })).prefs).toEqual(before);
  });
});

// ---- Money ----------------------------------------------------------------

const MONEY_KEYS = new Set(["rate_minor", "currency", "amounts", "amount_minor"]);

/** Paths of money fields that carry a value anywhere in a JSON response. */
function moneyFields(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => moneyFields(v, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) =>
      MONEY_KEYS.has(k) && v !== null && v !== undefined ? [`${path}.${k}`] : moneyFields(v, `${path}.${k}`),
    );
  }
  return [];
}

const moneyReads: [string, () => string][] = [
  ["clients", () => "/api/clients"],
  ["board", () => `/api/boards/${A.boardId}`],
  ["boards", () => "/api/boards"],
  ["time entries of a task", () => `/api/tasks/${A.taskId}/time-entries`],
  ["task", () => `/api/tasks/${A.taskId}`],
  ["own time entries", () => "/api/time-entries?start=2026-10-01&end=2026-12-31"],
  ["active timer", () => "/api/timer/active"],
  ["timesheet", () => "/api/timesheet?start=2026-01-01&end=2026-12-31"],
  ["report", () => "/api/reports?start=2026-01-01&end=2026-12-31"],
];

describe("money is hidden from members and viewers by default", () => {
  describe.each([
    ["member", () => member],
    ["viewer (all)", () => viewerAll],
    ["viewer (selected)", () => viewerSel],
  ])("%s", (_name, who) => {
    it.each(moneyReads)("%s has no money fields", async (_l, path) => {
      const r = await api(path(), { as: who() });
      expect(r.status, r.text).toBe(200);
      expect(moneyFields(r.body)).toEqual([]);
    });

    it("timesheet CSV has no money columns", async () => {
      const r = await api("/api/timesheet/export?start=2026-01-01&end=2026-12-31", { as: who() });
      expect(r.status).toBe(200);
      const header = r.text.split(/\r?\n/)[0].toLowerCase();
      expect(header).not.toMatch(/rate|amount|currency/);
    });
  });

  it("the owner sees money", async () => {
    const r = await ok("/api/clients", { as: A.owner });
    expect(moneyFields(r).length).toBeGreaterThan(0);
  });

  it("members see money once the owner allows it", async () => {
    await ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_money: true } });
    try {
      const r = await ok("/api/clients", { as: member });
      expect(moneyFields(r).length).toBeGreaterThan(0);
    } finally {
      await ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_money: false } });
    }
  });
});

describe("sign-in methods (Continue with Google) belong to each login", () => {
  const googleOf = (userId: string) =>
    env.DB.prepare("SELECT subject FROM user_identities WHERE user_id = ? AND provider = 'google'")
      .bind(userId)
      .first<{ subject: string }>();
  const link = (s: Session) =>
    env.DB.prepare("INSERT OR IGNORE INTO user_identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)")
      .bind(`sub-${s.id}`, s.id, s.email)
      .run();

  it.each([
    ["member", () => member],
    ["viewer (all)", () => viewerAll],
    ["viewer (selected)", () => viewerSel],
  ])("a %s sees and disconnects only their own", async (_l, who) => {
    const s = who();
    await link(A.owner);
    await link(s);
    const list = await ok("/api/account/sign-in-methods", { as: s });
    expect(list).toMatchObject({ has_password: true, google: { email: s.email } });
    expect(JSON.stringify(list)).not.toContain(A.owner.email);
    const r = await api("/api/account/sign-in-methods/google", { method: "DELETE", as: s });
    expect(r.status, r.text).toBe(200);
    expect(await googleOf(s.id)).toBeNull();
    expect((await googleOf(A.owner.id))?.subject).toBe(`sub-${A.owner.id}`);
  });
});
