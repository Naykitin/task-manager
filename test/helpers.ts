import { env, exports } from "cloudflare:workers";
import { encryptSecret } from "../worker/lib/secretbox.ts";
import { capturedEmails, type EmailMessage } from "../worker/lib/email.ts";

export const BASE = "https://naykit.test";

let ipSeq = 0;
/** A fresh client IP per request keeps the per-IP auth rate limit out of the way. */
function nextIp(): string {
  ipSeq += 1;
  return `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
}

export interface ApiResult<T = any> {
  status: number;
  body: T;
  text: string;
  headers: Headers;
}

export interface CallOptions {
  method?: string;
  body?: unknown;
  /** Session cookie of the caller (`name=value`); omit for anonymous calls. */
  as?: Session | null;
}

/** Calls the Worker the way the browser app does (same-origin, JSON). */
export async function api<T = any>(path: string, opts: CallOptions = {}): Promise<ApiResult<T>> {
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { "cf-connecting-ip": nextIp() };
  if (opts.as) headers.cookie = opts.as.cookie;
  if (method !== "GET" && method !== "HEAD") headers.Origin = BASE;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await exports.default.fetch(new Request(`${BASE}${path}`, { method, headers, body }));
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed as T, text, headers: res.headers };
}

/** Like `api`, but fails the test unless the response is 2xx. */
export async function ok<T = any>(path: string, opts: CallOptions = {}): Promise<T> {
  const r = await api<T>(path, opts);
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`${opts.method ?? "GET"} ${path} -> ${r.status}: ${r.text.slice(0, 200)}`);
  }
  return r.body;
}

export interface Session {
  id: string;
  email: string;
  cookie: string;
}

export const PASSWORD = "correct horse battery staple";

/** TERMS_VERSION in vitest.config.ts: consent is on in tests, as it will be in production. */
export const TERMS = "test-terms-1";

function cookieFrom(res: ApiResult): string {
  const raw = res.headers.get("set-cookie");
  if (!raw) throw new Error("no session cookie in response");
  return raw.split(";")[0];
}

/** Polls the test email capture until `match` finds a message (emails are sent in the background). */
export async function waitForEmail(match: (m: EmailMessage) => boolean, what = "email", timeoutMs = 3000): Promise<EmailMessage> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = capturedEmails().filter(match).at(-1);
    if (found) return found;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * Registers an owner. Most tests exercise roles and isolation, not plans, so
 * the account gets a Pro grant unless `plan: "free"` is asked for (plans.test.ts).
 * With email flows on, it waits for the verification email (sent in the background,
 * so it cannot land after a snapshot) and then marks the email confirmed, as adding
 * members needs it; `verified: false` leaves it unconfirmed (test/email.test.ts).
 */
export async function register(
  email: string,
  opts: { plan?: "free" | "pro" | "team"; verified?: boolean; tips?: boolean } = {},
): Promise<Session> {
  const r = await api("/api/auth/register", {
    method: "POST",
    body: { email, password: PASSWORD, terms_version: TERMS, ...(opts.tips ? { tips: true } : {}) },
  });
  if (r.status !== 201) throw new Error(`register ${email} -> ${r.status}: ${r.text}`);
  const id: string = r.body.user.id;
  if (env.EMAIL_FLOWS === "1" && env.EMAIL_PROVIDER === "test") {
    await waitForEmail((m) => m.to === email && m.subject.startsWith("Confirm"), `verification email to ${email}`);
    if (opts.verified !== false) {
      await env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
    }
  }
  const plan = opts.plan ?? "pro";
  if (plan !== "free") await grantPlan(id, plan);
  return { id, email, cookie: cookieFrom(r) };
}

/** What `npm run admin -- grant` does: a plan grant for an account. */
export async function grantPlan(
  accountId: string,
  plan: "pro" | "team",
  opts: { expiresAt?: string; reason?: string } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO plan_grants (id, account_id, plan, reason, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, accountId, plan, opts.reason ?? "tester", opts.expiresAt ?? null)
    .run();
  return id;
}

export async function login(email: string): Promise<Session> {
  const r = await api("/api/auth/login", { method: "POST", body: { email, password: PASSWORD } });
  if (r.status !== 200) throw new Error(`login ${email} -> ${r.status}: ${r.text}`);
  return { id: r.body.user.id, email, cookie: cookieFrom(r) };
}

/** Creates a member or viewer in the owner's account and signs them in. */
export async function addMember(
  owner: Session,
  email: string,
  role: "member" | "viewer",
  viewer?: { scope: "all" | "selected"; clientIds?: string[] },
): Promise<Session> {
  const body: Record<string, unknown> = { email, password: PASSWORD, role };
  if (viewer) {
    body.viewer_scope = viewer.scope;
    if (viewer.clientIds) body.client_ids = viewer.clientIds;
  }
  await ok("/api/account/members", { method: "POST", as: owner, body });
  const session = await login(email);
  // A new login is asked to accept the Terms first, like in the app.
  await ok("/api/account/terms", { method: "POST", as: session, body: { version: TERMS } });
  return session;
}

/** Everything one account owns, created through the real API where possible. */
export interface AccountData {
  owner: Session;
  /** Unique text placed in every piece of content, to detect leaks in responses. */
  marker: string;
  clientId: string;
  otherClientId: string;
  /** Board linked to `clientId`. */
  boardId: string;
  columnId: string;
  taskId: string;
  checklistItemId: string;
  /** The owner's own finished time entry on `taskId`. */
  entryId: string;
  /** Board linked to `otherClientId`, with one task. */
  otherBoardId: string;
  otherTaskId: string;
  /** The default board created at registration (no client). */
  defaultBoardId: string;
  voiceNoteId: string;
}

export async function seedAccount(tag: string): Promise<AccountData> {
  const marker = `MARKER-${tag}-${crypto.randomUUID().slice(0, 8)}`;
  const owner = await register(`owner-${tag}@example.test`);

  const defaultBoards = await ok("/api/boards", { as: owner });
  const defaultBoardId: string = defaultBoards.boards[0].id;

  const client = await ok("/api/clients", {
    method: "POST",
    as: owner,
    body: { name: `Client ${marker}`, rate_minor: 5000, currency: "EUR" },
  });
  const otherClient = await ok("/api/clients", {
    method: "POST",
    as: owner,
    body: { name: `Other client ${marker}`, rate_minor: 7000, currency: "EUR" },
  });

  const board = await ok("/api/boards", {
    method: "POST",
    as: owner,
    body: { name: `Board ${marker}`, client_id: client.client.id },
  });
  const column = await ok("/api/columns", {
    method: "POST",
    as: owner,
    body: { board_id: board.board.id, name: `Column ${marker}` },
  });
  const task = await ok("/api/tasks", {
    method: "POST",
    as: owner,
    body: { column_id: column.column.id, title: `Task ${marker}`, description: `Secret ${marker}` },
  });
  const items = await ok(`/api/tasks/${task.task.id}/checklist`, {
    method: "POST",
    as: owner,
    body: { text: `Step ${marker}` },
  });
  const entry = await ok(`/api/tasks/${task.task.id}/time-entries`, {
    method: "POST",
    as: owner,
    body: { started_at: "2026-11-02T09:00:00.000Z", ended_at: "2026-11-02T10:30:00.000Z" },
  });

  const otherBoard = await ok("/api/boards", {
    method: "POST",
    as: owner,
    body: { name: `Other board ${marker}`, client_id: otherClient.client.id },
  });
  const otherColumn = await ok("/api/columns", {
    method: "POST",
    as: owner,
    body: { board_id: otherBoard.board.id, name: `Other column ${marker}` },
  });
  const otherTask = await ok("/api/tasks", {
    method: "POST",
    as: owner,
    body: { column_id: otherColumn.column.id, title: `Other task ${marker}` },
  });

  // Voice notes need a saved Anthropic key to be created through the API; seed
  // one directly and switch the Voice Inbox on for this account.
  const voiceNoteId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO voice_notes (id, user_id, transcript) VALUES (?, ?, ?)").bind(
      voiceNoteId,
      owner.id,
      `Voice ${marker}`,
    ),
    env.DB.prepare(
      "INSERT INTO user_settings (user_id, voice_enabled) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET voice_enabled = 1",
    ).bind(owner.id),
  ]);

  return {
    owner,
    marker,
    clientId: client.client.id,
    otherClientId: otherClient.client.id,
    boardId: board.board.id,
    columnId: column.column.id,
    taskId: task.task.id,
    checklistItemId: items.items[0].id,
    entryId: entry.entry.id,
    otherBoardId: otherBoard.board.id,
    otherTaskId: otherTask.task.id,
    defaultBoardId,
    voiceNoteId,
  };
}

// ---- MCP -------------------------------------------------------------------

export type Scope = "read" | "write" | "delete";

/** Creates an API key for the signed-in user and returns the raw key. */
export async function createApiKey(as: Session, scopes: Scope[] = ["read", "write", "delete"]): Promise<string> {
  const r = await ok("/api/api-keys", { method: "POST", as, body: { name: "test key", scopes } });
  return r.key;
}

let rpcId = 0;

/** One JSON-RPC call to /mcp with an API key (no Origin: a server-side client). */
export async function mcp(key: string, method: string, params?: unknown): Promise<any> {
  rpcId += 1;
  const res = await exports.default.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": nextIp(),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
    }),
  );
  const text = await res.text();
  if (res.status !== 200) throw new Error(`MCP ${method} -> ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

export interface ToolResult {
  /** JSON-RPC error (e.g. unknown tool), if any. */
  rpcError?: { code: number; message: string };
  isError: boolean;
  text: string;
}

export async function callTool(key: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const r = await mcp(key, "tools/call", { name, arguments: args });
  if (r.error) return { rpcError: r.error, isError: true, text: r.error.message };
  const text = (r.result.content ?? []).map((c: { text?: string }) => c.text ?? "").join("\n");
  return { isError: r.result.isError === true, text };
}

export async function toolNames(key: string): Promise<string[]> {
  const r = await mcp(key, "tools/list");
  return r.result.tools.map((t: { name: string }) => t.name).sort();
}

/**
 * Stores a fake, encrypted Anthropic key for the account without the API's
 * live validation call. Tests that use it must block outbound fetch.
 */
export async function seedAnthropicKey(accountId: string): Promise<void> {
  const fake = "sk-ant-test-not-a-real-key-0000000000000000";
  const enc = await encryptSecret(env, accountId, fake);
  await env.DB.prepare(
    `INSERT INTO user_settings (user_id, anthropic_key_enc, anthropic_key_last4) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET anthropic_key_enc = excluded.anthropic_key_enc,
                                        anthropic_key_last4 = excluded.anthropic_key_last4`,
  )
    .bind(accountId, enc, fake.slice(-4))
    .run();
}

/** Row counts of everything an account owns, to prove a refused request changed nothing. */
export async function snapshot(accountId: string): Promise<Record<string, unknown>> {
  const q = (sql: string) => env.DB.prepare(sql).bind(accountId).first();
  return {
    boards: await q("SELECT COUNT(*) n, group_concat(name, '|') names FROM (SELECT name FROM boards WHERE user_id = ? ORDER BY id)"),
    columns: await q(
      "SELECT COUNT(*) n, group_concat(name || ':' || position, '|') v FROM (SELECT c.name, c.position FROM columns c JOIN boards b ON b.id = c.board_id WHERE b.user_id = ? ORDER BY c.id)",
    ),
    tasks: await q(
      "SELECT COUNT(*) n, group_concat(title || ':' || column_id || ':' || ifnull(description, ''), '|') v FROM (SELECT t.title, t.column_id, t.description FROM tasks t JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id WHERE b.user_id = ? ORDER BY t.id)",
    ),
    checklist: await q(
      "SELECT COUNT(*) n, group_concat(text || ':' || done, '|') v FROM (SELECT i.text, i.done FROM task_checklist_items i JOIN tasks t ON t.id = i.task_id JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id WHERE b.user_id = ? ORDER BY i.id)",
    ),
    entries: await q(
      "SELECT COUNT(*) n, group_concat(started_at || ':' || ifnull(ended_at, ''), '|') v FROM (SELECT e.started_at, e.ended_at FROM time_entries e JOIN tasks t ON t.id = e.task_id JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id WHERE b.user_id = ? ORDER BY e.id)",
    ),
    clients: await q(
      "SELECT COUNT(*) n, group_concat(name || ':' || ifnull(rate_minor, '') || ':' || ifnull(archived_at, ''), '|') v FROM (SELECT name, rate_minor, archived_at FROM clients WHERE user_id = ? ORDER BY id)",
    ),
    client_links: await q(
      "SELECT COUNT(*) n, group_concat(token_hash || ':' || show_money || show_people || show_descriptions || ':' || ifnull(expires_at, ''), '|') v FROM (SELECT * FROM client_links WHERE account_id = ? ORDER BY id)",
    ),
    voice: await q("SELECT COUNT(*) n, group_concat(status, '|') v FROM (SELECT status FROM voice_notes WHERE user_id = ? ORDER BY id)"),
  };
}
