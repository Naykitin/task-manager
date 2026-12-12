// The email-confirmation gate (worker/verification.ts): client links need a confirmed
// owner; 14 days after sign-up an account whose owner has not confirmed is read-only
// for every login in it, over REST and MCP, until the owner confirms.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EMAIL_DEADLINE_FROM, VERIFY_GRACE_DAYS } from "../worker/verification.ts";
import {
  addMember,
  api,
  callTool,
  createApiKey,
  ok,
  PASSWORD,
  register,
  seedAccount,
  snapshot,
  type AccountData,
  type Session,
} from "./helpers.ts";

const DAY = 86_400_000;

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in verify-deadline tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Puts the clock past the deadline of an owner who signed up 20 days "ago": the deadline
 * counts from EMAIL_DEADLINE_FROM at the earliest, so before that date plus the grace
 * days only a later clock gets there. Only Date is faked (the tests still await timers).
 */
function pastDeadline(): number {
  const now = Math.max(Date.now(), Date.parse(EMAIL_DEADLINE_FROM) + (VERIFY_GRACE_DAYS + 1) * DAY);
  vi.useFakeTimers({ toFake: ["Date"], now });
  return now;
}

/** The owner has not confirmed and signed up 20 days before `now`. */
async function unconfirm(ownerId: string, now: number): Promise<void> {
  await env.DB.prepare("UPDATE users SET email_verified_at = NULL, created_at = ? WHERE id = ?")
    .bind(new Date(now - 20 * DAY).toISOString(), ownerId)
    .run();
}

async function confirm(ownerId: string): Promise<void> {
  await env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").bind(new Date().toISOString(), ownerId).run();
}

function expectLocked(r: { status: number; body: any; text: string }) {
  expect(r.status, r.text).toBe(403);
  expect(r.body.code).toBe("email_unverified");
  expect(r.body.error).toMatch(/read-only/);
}

/** Not refused by the gate (the route itself may still say 404 for a made-up id). */
function expectOpen(r: { status: number; body: any; text: string }) {
  expect(r.body?.code, r.text).not.toBe("email_unverified");
  expect(r.status, r.text).not.toBe(403);
}

describe("client links need a confirmed owner", () => {
  it("refuses creating and rotating a link before confirmation, allows it after", async () => {
    const owner = await register("vd-link@example.test", { verified: false });
    const client = await ok("/api/clients", { method: "POST", as: owner, body: { name: "Acme" } });
    const id = client.client.id;

    const put = await api(`/api/clients/${id}/link`, { method: "PUT", as: owner, body: {} });
    expect(put.status, put.text).toBe(403);
    expect(put.body.code).toBe("email_unverified");
    expect(put.body.error).toMatch(/confirm your email/i);
    const rotate = await api(`/api/clients/${id}/link/rotate`, { method: "POST", as: owner });
    expect(rotate.body.code).toBe("email_unverified");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM client_links WHERE account_id = ?").bind(owner.id).first<{ n: number }>();
    expect(n!.n).toBe(0);
    // Reading and revoking are not gated.
    expectOpen(await api(`/api/clients/${id}/link`, { as: owner }));
    expectOpen(await api(`/api/clients/${id}/link`, { method: "DELETE", as: owner }));

    await confirm(owner.id);
    expect((await api(`/api/clients/${id}/link`, { method: "PUT", as: owner, body: {} })).status).toBe(201);
    expect((await api(`/api/clients/${id}/link/rotate`, { method: "POST", as: owner })).status).toBe(200);
  });

  it("has no MCP equivalent to gate", async () => {
    const owner = await register("vd-link-mcp@example.test");
    const key = await createApiKey(owner);
    const r = await callTool(key, "create_client_link", {});
    expect(r.rpcError?.message).toMatch(/Unknown tool/);
  });
});

describe("within the grace period", () => {
  it("writes work and /me shows the deadline", async () => {
    const owner = await register("vd-grace@example.test", { verified: false });
    const key = await createApiKey(owner);
    await ok("/api/boards", { method: "POST", as: owner, body: { name: "Fresh board" } });
    const t = await callTool(key, "create_board", { name: "From MCP" });
    expect(t.isError, t.text).toBe(false);

    const me = (await ok("/api/auth/me", { as: owner })).user;
    expect(me.read_only_unverified).toBe(false);
    const created = Date.parse(me.created_at);
    const expected = Math.max(created, Date.parse(EMAIL_DEADLINE_FROM)) + VERIFY_GRACE_DAYS * DAY;
    expect(Date.parse(me.verify_deadline)).toBe(expected);
  });

  it("a confirmed owner has no deadline", async () => {
    const owner = await register("vd-confirmed@example.test");
    const me = (await ok("/api/auth/me", { as: owner })).user;
    expect(me.verify_deadline).toBeUndefined();
    expect(me.read_only_unverified).toBe(false);
  });
});

describe("after the deadline the account is read-only", () => {
  let A: AccountData;
  let member: Session;
  let viewer: Session;
  let ownerKey: string;
  let memberKey: string;
  let memberTaskTimer: string;

  beforeAll(async () => {
    A = await seedAccount("vd-lock");
    member = await addMember(A.owner, "vd-lock-member@example.test", "member");
    viewer = await addMember(A.owner, "vd-lock-viewer@example.test", "viewer", { scope: "all" });
    ownerKey = await createApiKey(A.owner);
    memberKey = await createApiKey(member);
    // Timers running when the lock starts: they may still be stopped.
    await ok(`/api/tasks/${A.taskId}/timer/start`, { method: "POST", as: A.owner });
    memberTaskTimer = A.otherTaskId;
    await ok(`/api/tasks/${memberTaskTimer}/timer/start`, { method: "POST", as: member });
  });

  it("/me tells every login of the account", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    for (const s of [A.owner, member, viewer]) {
      const me = (await ok("/api/auth/me", { as: s })).user;
      expect(me.read_only_unverified, s.email).toBe(true);
      expect(Date.parse(me.verify_deadline)).toBeLessThanOrEqual(now);
    }
  });

  it("refuses REST writes for owner, member and viewer, and changes nothing", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    const before = await snapshot(A.owner.id);
    for (const as of [A.owner, member]) {
      expectLocked(await api("/api/tasks", { method: "POST", as, body: { column_id: A.columnId, title: "Nope" } }));
      expectLocked(await api(`/api/tasks/${A.taskId}`, { method: "PATCH", as, body: { title: "Changed" } }));
      expectLocked(await api(`/api/tasks/${A.taskId}`, { method: "DELETE", as }));
      expectLocked(await api("/api/columns", { method: "POST", as, body: { board_id: A.boardId, name: "X" } }));
      expectLocked(await api(`/api/checklist/${A.checklistItemId}`, { method: "PATCH", as, body: { done: true } }));
      expectLocked(await api(`/api/tasks/${A.defaultBoardId}/timer/start`, { method: "POST", as }));
      expectLocked(await api("/api/pomodoro/start", { method: "POST", as, body: { task_id: A.taskId } }));
      expectLocked(await api("/api/account/profile", { method: "PATCH", as, body: { display_name: "New" } }));
      expectLocked(await api("/api/settings", { method: "PATCH", as, body: {} }));
      expectLocked(await api("/api/api-keys", { method: "POST", as, body: { name: "k", scopes: ["read"] } }));
    }
    expectLocked(await api("/api/boards", { method: "POST", as: A.owner, body: { name: "Nope" } }));
    expectLocked(await api(`/api/clients/${A.clientId}`, { method: "PATCH", as: A.owner, body: { name: "Renamed" } }));
    expectLocked(await api(`/api/time-entries/${A.entryId}`, { method: "DELETE", as: A.owner }));
    expectLocked(await api("/api/account/members", { method: "POST", as: A.owner, body: { email: "x@example.test", password: PASSWORD } }));
    // A viewer gets the same answer (and could not write anyway).
    expectLocked(await api("/api/account/profile", { method: "PATCH", as: viewer, body: { display_name: "V" } }));
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it("refuses MCP write tools for owner and member", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    const before = await snapshot(A.owner.id);
    for (const key of [ownerKey, memberKey]) {
      for (const [name, args] of [
        ["create_task", { column_id: A.columnId, title: "Nope" }],
        ["update_task", { task_id: A.taskId, title: "Changed" }],
        ["start_timer", { task_id: A.defaultBoardId }],
        ["add_checklist_items", { task_id: A.taskId, items: ["x"] }],
        ["delete_task", { task_id: A.taskId }],
        ["pomodoro_action", { action: "pause" }],
      ] as const) {
        const r = await callTool(key, name, args);
        expect(r.isError, `${name}: ${r.text}`).toBe(true);
        expect(r.text, name).toMatch(/read-only/);
      }
    }
    const created = await callTool(ownerKey, "create_board", { name: "Nope" });
    expect(created.text).toMatch(/read-only/);
    expect(await snapshot(A.owner.id)).toEqual(before);
  });

  it("keeps reads working over REST and MCP", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    for (const as of [A.owner, member, viewer]) {
      await ok("/api/boards", { as });
      await ok(`/api/boards/${A.boardId}`, { as });
      await ok("/api/tasks/search", { method: "POST", as, body: { q: "Task" } });
      await ok("/api/timesheet?start=2026-11-01&end=2026-11-30", { as });
      await ok("/api/account/export", { as });
      await ok("/api/account/sessions", { as });
    }
    for (const key of [ownerKey, memberKey]) {
      const boards = await callTool(key, "list_boards", {});
      expect(boards.isError, boards.text).toBe(false);
      const board = await callTool(key, "get_board", { board_id: A.boardId });
      expect(board.isError, board.text).toBe(false);
    }
  });

  it("lets running timers and Pomodoro be stopped", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    expectOpen(await api(`/api/tasks/${memberTaskTimer}/timer/stop`, { method: "POST", as: member }));
    const running = await env.DB.prepare("SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ? AND ended_at IS NULL")
      .bind(member.id)
      .first<{ n: number }>();
    expect(running!.n).toBe(0);
    const stop = await callTool(ownerKey, "stop_timer", { task_id: A.taskId });
    expect(stop.isError, stop.text).toBe(false);
    expectOpen(await api("/api/pomodoro/stop", { method: "POST", as: A.owner }));
    const pomo = await callTool(memberKey, "pomodoro_action", { action: "stop" });
    expect(pomo.text).not.toMatch(/read-only/);
  });

  it("keeps the ways to confirm, fix access or leave open", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    // Resend (the sign-up link is past its cooldown by now).
    await env.DB.prepare("UPDATE email_tokens SET created_at = ? WHERE user_id = ?")
      .bind(new Date(now - 2 * DAY).toISOString(), A.owner.id)
      .run();
    expectOpen(await api("/api/account/verify-email/resend", { method: "POST", as: A.owner }));
    for (const as of [A.owner, member, viewer]) {
      expectOpen(await api("/api/account/terms", { method: "POST", as, body: { version: "test-terms-1" } }));
      expectOpen(await api("/api/account/onboarding", { method: "POST", as }));
      expectOpen(await api("/api/account/email-prefs", { method: "PATCH", as, body: { timer_hours: 5 } }));
      expectOpen(await api("/api/account/sessions/no-such-session", { method: "DELETE", as }));
      expectOpen(await api("/api/oauth/grants/no-such-grant", { method: "DELETE", as }));
      expectOpen(await api("/api/api-keys/no-such-key", { method: "DELETE", as }));
    }
    expectOpen(await api(`/api/clients/${A.clientId}/link`, { method: "DELETE", as: A.owner }));
    // A real API key revocation works.
    const keys = (await ok("/api/api-keys", { as: member })).keys as { id: string }[];
    expect((await api(`/api/api-keys/${keys[0].id}`, { method: "DELETE", as: member })).status).toBe(200);
    // A stored Anthropic key can be removed, and the owner can remove a login.
    expectOpen(await api("/api/settings/anthropic-key", { method: "DELETE", as: A.owner }));
    expect((await api(`/api/account/members/${viewer.id}`, { method: "DELETE", as: A.owner })).status).toBe(200);
    // Removing is open, but a member still may not remove anyone (requireCan).
    expect((await api(`/api/account/members/${A.owner.id}`, { method: "DELETE", as: member })).status).toBe(403);
  });

  it("lets a login disconnect Google, but not connect it", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    await env.DB.prepare("INSERT OR IGNORE INTO user_identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)")
      .bind(`sub-${member.id}`, member.id, member.email)
      .run();
    const del = await api("/api/account/sign-in-methods/google", { method: "DELETE", as: member });
    expect(del.status, del.text).toBe(200);
    expectLocked(await api("/api/account/sign-in-methods/google/link", { method: "POST", as: member, body: { password: PASSWORD } }));
  });

  it("lifts at once when the owner confirms", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    expectLocked(await api(`/api/tasks/${A.taskId}`, { method: "PATCH", as: member, body: { title: "Before" } }));
    await confirm(A.owner.id);
    await ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: member, body: { title: "After" } });
    const t = await callTool(ownerKey, "update_task", { task_id: A.taskId, title: "After MCP" });
    expect(t.isError, t.text).toBe(false);
    const me = (await ok("/api/auth/me", { as: member })).user;
    expect(me.read_only_unverified).toBe(false);
    expect(me.verify_deadline).toBeUndefined();
  });

  it("does not lock while email flows are off (nobody could confirm)", async () => {
    const now = pastDeadline();
    await unconfirm(A.owner.id, now);
    const e = env as unknown as Record<string, string | undefined>;
    const saved = e.EMAIL_FLOWS;
    e.EMAIL_FLOWS = undefined;
    try {
      await ok(`/api/tasks/${A.taskId}`, { method: "PATCH", as: member, body: { title: "Flows off" } });
      const t = await callTool(ownerKey, "update_task", { task_id: A.taskId, title: "Flows off MCP" });
      expect(t.isError, t.text).toBe(false);
      const me = (await ok("/api/auth/me", { as: A.owner })).user;
      expect("read_only_unverified" in me).toBe(false);
      expect("verify_deadline" in me).toBe(false);
    } finally {
      e.EMAIL_FLOWS = saved;
      await confirm(A.owner.id);
    }
  });
});

describe("leaving a read-only account", () => {
  it("password change, sign out everywhere, a member leaving and deleting the account all work", async () => {
    const owner = await register("vd-leave@example.test");
    const member = await addMember(owner, "vd-leave-member@example.test", "member");
    const now = pastDeadline();
    await unconfirm(owner.id, now);

    const pw = await api("/api/account/password", {
      method: "POST",
      as: owner,
      body: { current_password: PASSWORD, new_password: "another long passphrase 7" },
    });
    expect(pw.status, pw.text).toBe(200);
    const cookie = pw.headers.get("set-cookie")?.split(";")[0];
    const ownerNow: Session = cookie ? { ...owner, cookie } : owner;
    const out = await api("/api/account/sign-out-everywhere", { method: "POST", as: ownerNow });
    expectOpen(out);
    const kept = out.headers.get("set-cookie")?.split(";")[0];
    const ownerLast: Session = kept ? { ...owner, cookie: kept } : ownerNow;

    const left = await api("/api/account/delete", { method: "POST", as: member, body: { password: PASSWORD, confirm: "DELETE" } });
    expect(left.status, left.text).toBe(200);
    const gone = await api("/api/account/delete", {
      method: "POST",
      as: ownerLast,
      body: { password: "another long passphrase 7", confirm: "DELETE" },
    });
    expect(gone.status, gone.text).toBe(200);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?").bind(owner.id).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("logout works", async () => {
    const owner = await register("vd-logout@example.test");
    const now = pastDeadline();
    await unconfirm(owner.id, now);
    expect((await api("/api/auth/logout", { method: "POST", as: owner })).status).toBe(200);
  });
});
