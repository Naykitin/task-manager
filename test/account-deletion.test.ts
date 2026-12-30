// Account deletion and export (GDPR art. 17 and 20).
//
// The core check is schema-agnostic: build account B, take a dump of every
// row of every table, then build a rich account A, delete it, and require the
// database to equal the dump again. A new table that deletion forgets fails
// this test as soon as A has a row in it.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import accountDataSource from "../worker/routes/accountData.ts?raw";
import membersSource from "../worker/routes/members.ts?raw";
import {
  type AccountData,
  addMember,
  api,
  callTool,
  createApiKey,
  login,
  mcp,
  ok,
  register,
  seedAccount,
  type Session,
  snapshot,
} from "./helpers.ts";

/** Tables account deletion must know about. A new table must be added to
 * deleteWholeAccount() (and removeMemberLogin() if it holds per-login data),
 * to the export allowlists, and then here. */
const KNOWN_TABLES = [
  "admin_audit",
  "api_keys",
  "billing_checkouts",
  "billing_jobs",
  "billing_subscriptions",
  "boards",
  "client_links",
  "clients",
  "columns",
  "d1_migrations",
  "deleted_accounts",
  "email_prefs",
  "email_recipient_counts",
  "email_send_counts",
  "email_tokens",
  "mcp_audit_log",
  "oauth_clients",
  "oauth_codes",
  "oauth_tokens",
  "plan_grants",
  "login_devices",
  "pomodoro_done",
  "pomodoro_sessions",
  "sessions",
  "task_checklist_items",
  "task_links",
  "tasks",
  "terms_acceptances",
  "time_entries",
  "user_identities",
  "user_settings",
  "users",
  "viewer_clients",
  "voice_notes",
];

/** Not user data: app-level registrations (e.g. "Claude"), the deletion log, the
 * operator log (ids only), the global email count per day (no ids at all) and the
 * short-lived per-address email cap. */
const NOT_ACCOUNT_DATA = new Set([
  "admin_audit",
  "deleted_accounts",
  "email_send_counts",
  // Per-address email cap: an address hash, no login id, pruned after two days; it must
  // outlive a deletion, or deleting and re-creating a login would reset it.
  "email_recipient_counts",
  "oauth_clients",
  "d1_migrations",
  // Refunds and cancellations still owed at Paddle: Paddle ids only, and they must
  // outlive the account (lib/billing.ts).
  "billing_jobs",
]);

async function tables(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

/** Every row of every account-data table, in a stable order. */
async function dumpAll(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const t of await tables()) {
    if (NOT_ACCOUNT_DATA.has(t)) continue;
    const { results } = await env.DB.prepare(`SELECT * FROM "${t}"`).all<Record<string, unknown>>();
    out[t] = results.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Gives account A a row in every table that can hold account data. */
async function enrich(A: AccountData, member: Session, viewer: Session): Promise<string[]> {
  // Time and Pomodoro by the member.
  await ok(`/api/tasks/${A.taskId}/time-entries`, {
    method: "POST",
    as: member,
    body: { started_at: "2026-11-06T09:00:00.000Z", ended_at: "2026-11-06T10:00:00.000Z" },
  });
  await ok(`/api/boards/${A.boardId}`, { method: "PATCH", as: A.owner, body: { pomodoro_enabled: true } });
  await ok("/api/pomodoro/start", { method: "POST", as: member, body: { task_id: A.taskId } });
  await env.DB.prepare("INSERT INTO pomodoro_done (id, user_id, task_id, completed_at) VALUES (?, ?, ?, ?)")
    .bind(crypto.randomUUID(), member.id, A.taskId, "2026-11-06T09:25:00.000Z")
    .run();
  // A running timer for the owner.
  await ok(`/api/tasks/${A.otherTaskId}/timer/start`, { method: "POST", as: A.owner });

  // MCP: a task link, an audit log row, API keys for owner and member.
  const ownerKey = await createApiKey(A.owner);
  const memberKey = await createApiKey(member, ["read"]);
  const linked = await callTool(ownerKey, "link_tasks", {
    from_task_id: A.taskId,
    to_task_id: A.otherTaskId,
    relation_type: "blocks",
  });
  expect(linked.isError, linked.text).toBe(false);
  await mcp(memberKey, "tools/list");
  await waitFor(async () => {
    const r = await env.DB.prepare("SELECT COUNT(*) n FROM mcp_audit_log WHERE user_id = ?").bind(A.owner.id).first<{ n: number }>();
    return (r?.n ?? 0) > 0;
  }, "MCP audit row");

  // OAuth: a grant and a pending code for the viewer (no browser flow in tests).
  const clientId = `client-${crypto.randomUUID()}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES (?, ?, ?)").bind(
      clientId,
      "Test client",
      JSON.stringify(["https://client.example/cb"]),
    ),
    env.DB.prepare(
      `INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at)
       VALUES (?, ?, ?, ?, ?, 'read', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`,
    ).bind(crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), clientId, viewer.id),
    env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at)
       VALUES (?, ?, ?, 'https://client.example/cb', 'challenge', 'read', '2099-01-01T00:00:00.000Z')`,
    ).bind(crypto.randomUUID(), clientId, viewer.id),
  ]);

  // Reset links for the member and the viewer (the owner has a verify link from sign-up).
  for (const who of [member, viewer]) {
    await env.DB.prepare(
      "INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, 'reset', '2099-01-01T00:00:00.000Z')",
    )
      .bind(crypto.randomUUID(), who.id)
      .run();
  }

  // Email switches and known sign-in devices for every login.
  for (const who of [A.owner, member, viewer]) {
    await ok("/api/account/email-prefs", { method: "PATCH", as: who, body: { timer_hours: 5 } });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO login_devices (user_id, device_hash, first_seen_at, last_seen_at) VALUES (?, 'test-device', '2026-11-06T09:00:00.000Z', '2026-11-06T09:00:00.000Z')",
      ).bind(who.id),
    ]);
  }

  // A Google sign-in for every login (routes/google.ts).
  for (const who of [A.owner, member, viewer]) {
    await env.DB.prepare("INSERT INTO user_identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)")
      .bind(`sub-${who.id}`, who.id, who.email)
      .run();
  }

  // Personal settings for the member, a money switch for the owner.
  await ok("/api/settings", { method: "PATCH", as: member, body: { auto_stop_hours: 8 } });
  await ok("/api/settings", { method: "PATCH", as: A.owner, body: { members_see_money: true } });
  return [ownerKey, memberKey];
}

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("outbound fetch is not allowed in deletion tests");
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

/** Source of an exported top-level function, up to its closing brace (LF or CRLF). */
function functionBody(source: string, name: string): string {
  const body = new RegExp(`export async function ${name}[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(source)?.[0];
  if (!body) throw new Error(`function ${name} not found`);
  return body;
}

describe("schema guard", () => {
  it("every table is known to account deletion", async () => {
    const unknown = (await tables()).filter((t) => !KNOWN_TABLES.includes(t));
    expect(unknown, "add these tables to account deletion, the export and KNOWN_TABLES").toEqual([]);
  });

  // Local D1 honours ON DELETE CASCADE, so the behavioural tests below would
  // pass even if a DELETE were missing. Production D1 must not be trusted to
  // cascade (CLAUDE.md), so every account table needs an explicit DELETE.
  it("deleteWholeAccount() deletes every account table explicitly", () => {
    const body = functionBody(accountDataSource, "deleteWholeAccount");
    const missing = KNOWN_TABLES.filter((t) => !NOT_ACCOUNT_DATA.has(t)).filter(
      (t) => !new RegExp(`DELETE FROM ${t}\\b`).test(body),
    );
    expect(missing).toEqual([]);
  });

  it("removeMemberLogin() handles every per-login table explicitly", () => {
    const body = functionBody(membersSource, "removeMemberLogin");
    // Content belongs to the account; these tables hold rows of the login itself.
    const perLogin = [
      "api_keys",
      "email_prefs",
      "email_tokens",
      "login_devices",
      "mcp_audit_log",
      "oauth_codes",
      "oauth_tokens",
      "pomodoro_done",
      "pomodoro_sessions",
      "terms_acceptances",
      "time_entries",
      "user_identities",
      "user_settings",
      "users",
      "viewer_clients",
    ];
    const missing = perLogin.filter((t) => !new RegExp(`(DELETE FROM|UPDATE) ${t}\\b`).test(body));
    expect(missing).toEqual([]);
  });
});

describe("owner deletes the whole account", () => {
  let A: AccountData;
  let B: AccountData;
  let member: Session;
  let viewer: Session;
  let keys: string[];
  let dumpBefore: Record<string, unknown[]>;
  let bBefore: Record<string, unknown>;

  beforeAll(async () => {
    B = await seedAccount("del-b");
    dumpBefore = await dumpAll();
    bBefore = await snapshot(B.owner.id);

    A = await seedAccount("del-a");
    member = await addMember(A.owner, "member-del@example.test", "member");
    viewer = await addMember(A.owner, "viewer-del@example.test", "viewer", { scope: "selected", clientIds: [A.clientId] });
    keys = await enrich(A, member, viewer);
    // An id past the retention window: the next deletion purges it.
    await env.DB.prepare("INSERT INTO deleted_accounts (id, deleted_at) VALUES (?, ?)")
      .bind("expired-id", "2020-01-01T00:00:00.000Z")
      .run();
  });

  it("refuses a wrong password and changes nothing", async () => {
    const before = await dumpAll();
    const r = await api("/api/account/delete", { method: "POST", as: A.owner, body: { password: "wrong password!", confirm: "DELETE" } });
    expect(r.status).toBe(403);
    expect(await dumpAll()).toEqual(before);
  });

  it("refuses without the typed confirmation", async () => {
    const r = await api("/api/account/delete", {
      method: "POST",
      as: A.owner,
      body: { password: "correct horse battery staple", confirm: "delete" },
    });
    expect(r.status).toBe(400);
  });

  it("summarises what will be deleted", async () => {
    const s = await ok("/api/account/deletion-summary", { as: A.owner });
    expect(s).toMatchObject({ scope: "account", boards: 3, clients: 2, members: 2 });
    expect(s.tasks).toBeGreaterThanOrEqual(2);
    expect(s.time_entries).toBeGreaterThanOrEqual(3);
  });

  it("deletes and clears the session cookie", async () => {
    const r = await api("/api/account/delete", {
      method: "POST",
      as: A.owner,
      body: { password: "correct horse battery staple", confirm: "DELETE" },
    });
    expect(r.status, r.text).toBe(200);
    expect(r.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });

  it("leaves the database exactly as it was before the account existed", async () => {
    expect(await dumpAll()).toEqual(dumpBefore);
  });

  it("leaves no orphaned rows", async () => {
    const { results } = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(results).toEqual([]);
  });

  it("does not touch another account", async () => {
    expect(await snapshot(B.owner.id)).toEqual(bBefore);
  });

  it("records only the deleted ids and purges expired ones", async () => {
    const { results } = await env.DB.prepare("SELECT * FROM deleted_accounts ORDER BY id").all<Record<string, unknown>>();
    expect(results.map((r) => r.id).sort()).toEqual([A.owner.id, member.id, viewer.id].sort());
    expect(Object.keys(results[0]).sort()).toEqual(["deleted_at", "id"]);
  });

  it("ends every session and key of the account", async () => {
    for (const who of [A.owner, member, viewer]) {
      expect((await api("/api/auth/me", { as: who })).status).toBe(401);
    }
    for (const key of keys) {
      await expect(mcp(key, "tools/list")).rejects.toThrow(/401/);
    }
    await expect(login(A.owner.email)).rejects.toThrow(/401/);
  });

  it("frees the email for a new registration", async () => {
    const again = await register(A.owner.email);
    expect(again.id).not.toBe(A.owner.id);
    expect((await ok("/api/boards", { as: again })).boards).toHaveLength(1);
  });
});

describe("a member deletes their own login", () => {
  let A: AccountData;
  let member: Session;
  let entryCount: number;

  beforeAll(async () => {
    A = await seedAccount("self-del");
    member = await addMember(A.owner, "member-self@example.test", "member");
    await ok(`/api/tasks/${A.taskId}/time-entries`, {
      method: "POST",
      as: member,
      body: { started_at: "2026-11-07T09:00:00.000Z", ended_at: "2026-11-07T11:00:00.000Z" },
    });
    await ok(`/api/tasks/${A.otherTaskId}/timer/start`, { method: "POST", as: member });
    await createApiKey(member, ["read", "write"]);
    const r = await env.DB.prepare(
      "SELECT COUNT(*) n FROM time_entries e JOIN tasks t ON t.id = e.task_id JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id WHERE b.user_id = ?",
    )
      .bind(A.owner.id)
      .first<{ n: number }>();
    entryCount = r!.n;
  });

  it("sees a summary of their own data only", async () => {
    expect(await ok("/api/account/deletion-summary", { as: member })).toEqual({ scope: "login", time_entries: 2 });
  });

  it("deletes the login, keeps the account and the hours", async () => {
    const before = await snapshot(A.owner.id);
    const r = await api("/api/account/delete", {
      method: "POST",
      as: member,
      body: { password: "correct horse battery staple", confirm: "DELETE" },
    });
    expect(r.status, r.text).toBe(200);
    expect((await api("/api/auth/me", { as: member })).status).toBe(401);
    expect((await api("/api/auth/me", { as: A.owner })).status).toBe(200);

    // Content and the number of time entries are unchanged; the running timer was closed.
    const after = await snapshot(A.owner.id);
    expect(after.boards).toEqual(before.boards);
    expect(after.tasks).toEqual(before.tasks);
    const r2 = await env.DB.prepare(
      "SELECT COUNT(*) n, SUM(e.ended_at IS NULL) open, COUNT(DISTINCT e.user_id) people FROM time_entries e JOIN tasks t ON t.id = e.task_id JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id WHERE b.user_id = ?",
    )
      .bind(A.owner.id)
      .first<{ n: number; open: number; people: number }>();
    expect(r2).toEqual({ n: entryCount, open: 0, people: 1 });
  });

  it("leaves no row of the login anywhere", async () => {
    for (const t of await tables()) {
      if (t === "deleted_accounts") continue;
      const cols = (await env.DB.prepare(`PRAGMA table_info("${t}")`).all<{ name: string }>()).results.map((c) => c.name);
      for (const c of cols) {
        const r = await env.DB.prepare(`SELECT COUNT(*) n FROM "${t}" WHERE "${c}" = ?`).bind(member.id).first<{ n: number }>();
        expect(r!.n, `${t}.${c}`).toBe(0);
      }
    }
    const d = await env.DB.prepare("SELECT id FROM deleted_accounts WHERE id = ?").bind(member.id).first();
    expect(d).not.toBeNull();
  });
});

describe("export", () => {
  let A: AccountData;
  let B: AccountData;
  let member: Session;

  const SECRET_KEYS = [
    "password_hash",
    "sessions_valid_after",
    "key_hash",
    "anthropic_key_enc",
    "access_hash",
    "refresh_hash",
    "code_hash",
    "code_challenge",
  ];

  beforeAll(async () => {
    A = await seedAccount("exp-a");
    B = await seedAccount("exp-b");
    member = await addMember(A.owner, "member-exp@example.test", "member");
    await ok(`/api/tasks/${A.taskId}/time-entries`, {
      method: "POST",
      as: member,
      body: { started_at: "2026-11-08T09:00:00.000Z", ended_at: "2026-11-08T10:00:00.000Z" },
    });
    await createApiKey(A.owner);
  });

  it("gives the owner every piece of account data, as a download", async () => {
    const r = await api("/api/account/export", { as: A.owner });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toMatch(/attachment; filename="account-export-\d{4}-\d{2}-\d{2}\.json"/);
    expect(r.body).toMatchObject({ export_version: 1, scope: "account" });
    const ids = (k: string) => (r.body[k] as { id: string }[]).map((x) => x.id);
    expect(ids("boards")).toEqual(expect.arrayContaining([A.boardId, A.otherBoardId, A.defaultBoardId]));
    expect(ids("tasks")).toEqual(expect.arrayContaining([A.taskId, A.otherTaskId]));
    expect(ids("clients")).toEqual(expect.arrayContaining([A.clientId, A.otherClientId]));
    expect(ids("checklist_items")).toContain(A.checklistItemId);
    expect(ids("time_entries")).toContain(A.entryId);
    expect(ids("voice_notes")).toContain(A.voiceNoteId);
    expect(ids("users")).toEqual(expect.arrayContaining([A.owner.id, member.id]));
    expect(r.body.api_keys).toHaveLength(1);
    expect(r.text).toContain(`Secret ${A.marker}`); // task description
  });

  it.each([
    ["owner", () => A.owner],
    ["member", () => member],
  ])("never contains secrets or another account's data (%s)", async (_l, who) => {
    const r = await api("/api/account/export", { as: who() });
    for (const k of SECRET_KEYS) expect(r.text).not.toContain(`"${k}"`);
    expect(r.text).not.toContain(B.marker);
    expect(r.text).not.toContain(B.owner.email);
  });

  it("keeps a narrowed viewer's hours but not the titles of boards they no longer see", async () => {
    const viewer = await addMember(A.owner, "narrowed-exp@example.test", "member");
    await ok(`/api/tasks/${A.otherTaskId}/time-entries`, {
      method: "POST",
      as: viewer,
      body: { started_at: "2026-11-09T09:00:00.000Z", ended_at: "2026-11-09T10:00:00.000Z" },
    });
    await ok(`/api/account/members/${viewer.id}`, {
      method: "PATCH",
      as: A.owner,
      body: { role: "viewer", viewer_scope: "selected", client_ids: [A.clientId] },
    });
    const r = await api("/api/account/export", { as: viewer });
    expect(r.status, r.text).toBe(200);
    expect(r.body.time_entries).toHaveLength(1);
    expect(r.body.time_entries[0].task_title).toBeNull();
    expect(r.text).not.toContain("Other task");
  });

  it("gives a member only their own data, without money by default", async () => {
    const r = await api("/api/account/export", { as: member });
    expect(r.status).toBe(200);
    expect(r.body.scope).toBe("login");
    expect(r.body.users.map((u: { id: string }) => u.id)).toEqual([member.id]);
    expect(r.body.time_entries).toHaveLength(1);
    expect(r.body.boards).toBeUndefined();
    expect(r.text).not.toContain(A.owner.email);
    expect(r.text).not.toMatch(/"rate_minor":\s*\d/);
  });
});
