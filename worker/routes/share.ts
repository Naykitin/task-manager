// Read-only client link: a public page that shows one client's progress and hours
// to the client, without an account (migrations/0028_client_links.sql).
//
//   GET    /api/clients/:id/link         the link and its options (owner, Pro)
//   PUT    /api/clients/:id/link         create it, or change its options
//   POST   /api/clients/:id/link/rotate  a new link; the old one stops working
//   DELETE /api/clients/:id/link         revoke: the page answers 404 from now on
//   POST   /api/share { token, tzOffset } the public view (no sign-in, no cookie)
//
// Rules (private/legal-review-register.md, item 12):
// - The link is 256 random bits. Only its SHA-256 is looked up; an encrypted copy
//   lets the owner copy it again. It travels in the URL fragment (/share#<token>)
//   and the request body, so it is never in a request line, a log or a Referer.
// - Money, people's names and task descriptions are off unless the owner turns
//   them on for this link. Emails are never shown. Private boards never appear.
// - Revoked, expired, an archived client, a client or account that is gone, an
//   account without Pro, or the feature switched off (CLIENT_LINKS): all the same 404.
//   Revoking works on every plan.
// - Off in production until the legal review (env CLIENT_LINKS = "1" turns it on).
// - While email flows are on, creating, changing or rotating a link needs the owner's
//   email confirmed (verification.ts, 403 code "email_unverified"); revoking does not.
import type { Env } from "../env.ts";
import type { ClientLink, MoneyAmount, SharedTask, SharedView } from "../../shared/types.ts";
import type { Identity } from "../auth.ts";
import { sha256Hex } from "../apikeys.ts";
import { assertClientVisible } from "../db.ts";
import { requireCan } from "../permissions.ts";
import { parsePlan, PLAN_SQL, hasFeature, requirePlan } from "../plan.ts";
import { encryptionAvailable, encryptSecret, openSecret } from "../lib/secretbox.ts";
import { HttpError, isUniqueViolation, json, newId, nowIso, readJson } from "../util.ts";
import { allow, tooManyRequests } from "../ratelimit.ts";
import { Money } from "./timesheet.ts";
import { monthStart } from "../lib/budget.ts";

import { clientLinksEnabled } from "../lib/flags.ts";
import { requireVerifiedOwner } from "../verification.ts";
import { hosts } from "../hosts.ts";
export { clientLinksEnabled };

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** The page lists at most this many tasks (a Pro account can hold 50,000). */
const MAX_TASKS = 1000;
/** An expiry further away than this is refused (a year and a day). */
const MAX_EXPIRY_MS = 366 * 86_400_000;

/** 32 random bytes, base64url without padding: 43 characters. */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Binds the encrypted copy to its account and client: it opens for no other row. */
const aadFor = (accountId: string, clientId: string) => `client-link:${accountId}:${clientId}`;

/** The page lives on the app host when there is one (a call through workers.dev still gets it). */
const linkUrl = (env: Env, origin: string, token: string) => {
  const app = hosts(env).app;
  return `${app ? `https://${app}` : origin}/share#${token}`;
};

interface LinkRow {
  id: string;
  token_hash: string;
  token_enc: string | null;
  show_money: number;
  show_people: number;
  show_descriptions: number;
  expires_at: string | null;
  created_at: string;
}

const LINK_COLUMNS = "id, token_hash, token_enc, show_money, show_people, show_descriptions, expires_at, created_at";

async function loadLink(env: Env, accountId: string, clientId: string): Promise<LinkRow | null> {
  return env.DB.prepare(`SELECT ${LINK_COLUMNS} FROM client_links WHERE account_id = ? AND client_id = ?`)
    .bind(accountId, clientId)
    .first<LinkRow>();
}

/** The link as the owner sees it; `fresh` is a token made by this request. */
async function toClientLink(env: Env, origin: string, who: Identity, clientId: string, row: LinkRow, fresh?: string): Promise<ClientLink> {
  let token: string | null = null;
  if (fresh && (await sha256Hex(fresh)) === row.token_hash) token = fresh;
  else if (row.token_enc) {
    const aad = aadFor(who.accountId, clientId);
    const opened = await openSecret(env, aad, row.token_enc);
    token = opened?.plain ?? null;
    // Made with the previous key during a rotation: store it again with the current one,
    // so the link can still be copied once the previous key is removed.
    if (opened?.needsReencrypt && encryptionAvailable(env)) {
      await env.DB.prepare("UPDATE client_links SET token_enc = ? WHERE id = ? AND token_hash = ?")
        .bind(await encryptSecret(env, aad, opened.plain), row.id, row.token_hash)
        .run();
    }
  }
  return {
    url: token ? linkUrl(env, origin, token) : null,
    show_money: row.show_money === 1,
    show_people: row.show_people === 1,
    show_descriptions: row.show_descriptions === 1,
    expires_at: row.expires_at,
    created_at: row.created_at,
  };
}

/**
 * Every owner route: switched on, the owner, a client of this account (404 otherwise,
 * before the plan check, so a Free account learns nothing about other accounts), and
 * Pro to create or replace a link. Seeing and revoking one work on every plan: an
 * owner who lost Pro must still be able to cut a client off for good, or the link
 * would come back with Pro.
 */
async function guard(env: Env, who: Identity, clientId: string, needsPro: boolean): Promise<void> {
  if (!clientLinksEnabled(env)) throw new HttpError(404, "Not found");
  requireCan(who, "client:share");
  await assertClientVisible(env, who, clientId);
  if (needsPro) {
    // Creating, changing or replacing a link (not reading or revoking it).
    requirePlan(who, "client_links");
    requireVerifiedOwner(env, who, "sharing a client link");
  }
}

function parseFlag(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new HttpError(400, `${name} must be true or false`);
  return v ? 1 : 0;
}

function parseExpiry(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return v as undefined | null;
  if (typeof v !== "string" || v.length > 40) throw new HttpError(400, "expires_at must be an ISO date or null");
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new HttpError(400, "expires_at must be an ISO date or null");
  const now = Date.now();
  if (t <= now) throw new HttpError(400, "expires_at must be in the future");
  if (t - now > MAX_EXPIRY_MS) throw new HttpError(400, "expires_at can be at most a year away");
  return new Date(t).toISOString();
}

/** GET /api/clients/:id/link */
export async function getClientLink(url: URL, clientId: string, who: Identity, env: Env): Promise<Response> {
  await guard(env, who, clientId, false);
  const row = await loadLink(env, who.accountId, clientId);
  return json({ link: row ? await toClientLink(env, url.origin, who, clientId, row) : null });
}

/** PUT /api/clients/:id/link - { show_money?, show_people?, show_descriptions?, expires_at? } */
export async function putClientLink(req: Request, url: URL, clientId: string, who: Identity, env: Env): Promise<Response> {
  await guard(env, who, clientId, true);
  const body = await readJson<Record<string, unknown>>(req);
  const money = parseFlag(body.show_money, "show_money");
  const people = parseFlag(body.show_people, "show_people");
  const descriptions = parseFlag(body.show_descriptions, "show_descriptions");
  const expires = parseExpiry(body.expires_at);

  const existing = await loadLink(env, who.accountId, clientId);
  if (existing) {
    await env.DB.prepare(
      `UPDATE client_links SET show_money = ?, show_people = ?, show_descriptions = ?, expires_at = ?
        WHERE id = ? AND account_id = ?`,
    )
      .bind(
        money ?? existing.show_money,
        people ?? existing.show_people,
        descriptions ?? existing.show_descriptions,
        expires === undefined ? existing.expires_at : expires,
        existing.id,
        who.accountId,
      )
      .run();
    const row = await loadLink(env, who.accountId, clientId);
    // Revoked at the same moment: there is no link any more.
    if (!row) throw new HttpError(404, "This client has no link");
    return json({ link: await toClientLink(env, url.origin, who, clientId, row) });
  }

  const token = newToken();
  const enc = encryptionAvailable(env) ? await encryptSecret(env, aadFor(who.accountId, clientId), token) : null;
  try {
    await env.DB.prepare(
      `INSERT INTO client_links (id, account_id, client_id, token_hash, token_enc, show_money, show_people, show_descriptions, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(newId(), who.accountId, clientId, await sha256Hex(token), enc, money ?? 0, people ?? 0, descriptions ?? 0, expires ?? null, nowIso())
      .run();
  } catch (e) {
    // Two creates at the same moment: the other one won; answer with its link.
    if (!isUniqueViolation(e)) throw e;
  }
  const row = await loadLink(env, who.accountId, clientId);
  if (!row) throw new HttpError(409, "Try again");
  return json({ link: await toClientLink(env, url.origin, who, clientId, row, token) }, { status: 201 });
}

/** POST /api/clients/:id/link/rotate - a new link with the same options. */
export async function rotateClientLink(url: URL, clientId: string, who: Identity, env: Env): Promise<Response> {
  await guard(env, who, clientId, true);
  const token = newToken();
  const enc = encryptionAvailable(env) ? await encryptSecret(env, aadFor(who.accountId, clientId), token) : null;
  const res = await env.DB.prepare("UPDATE client_links SET token_hash = ?, token_enc = ?, created_at = ? WHERE account_id = ? AND client_id = ?")
    .bind(await sha256Hex(token), enc, nowIso(), who.accountId, clientId)
    .run();
  if (!res.meta.changes) throw new HttpError(404, "This client has no link");
  const row = await loadLink(env, who.accountId, clientId);
  if (!row) throw new HttpError(404, "This client has no link");
  return json({ link: await toClientLink(env, url.origin, who, clientId, row, token) });
}

/** DELETE /api/clients/:id/link */
export async function deleteClientLink(clientId: string, who: Identity, env: Env): Promise<Response> {
  await guard(env, who, clientId, false);
  await env.DB.prepare("DELETE FROM client_links WHERE account_id = ? AND client_id = ?").bind(who.accountId, clientId).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// The public view
// ---------------------------------------------------------------------------

const PUBLIC_HEADERS = {
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
};

/** One answer for every way a link can fail, so none of them can be told apart. */
function gone(): Response {
  return json({ error: "This link is not available" }, { status: 404, headers: PUBLIC_HEADERS });
}

interface ViewRow {
  account_id: string;
  client_id: string;
  show_money: number;
  show_people: number;
  show_descriptions: number;
  expires_at: string | null;
  name: string;
  color: string | null;
  is_personal: number;
  currency: string;
  budget_kind: string | null;
  budget_amount: number | null;
  budget_period: string | null;
  plan: string | null;
}

interface TimeRow {
  currency: string | null;
  secs: number;
  rate_secs: number;
}

/** The rate rule of Reports and the Timesheet: the entry's snapshot, else the client's rate. */
const RATE_COLUMNS = `COALESCE(te.rate_minor, cl.rate_minor) AS rate,
       CASE WHEN te.rate_minor IS NOT NULL THEN te.currency ELSE cl.currency END AS rate_currency`;

/** POST /api/share - { token, tzOffset? }. No sign-in; reads nothing but the link's client. */
export async function viewShare(req: Request, env: Env): Promise<Response> {
  if (!clientLinksEnabled(env)) return gone();
  let body: Record<string, unknown> | null;
  try {
    body = await readJson<Record<string, unknown> | null>(req);
  } catch {
    return gone();
  }
  // `null`, a number or an array is valid JSON but not a request (it threw a 500 once).
  if (!body || typeof body !== "object" || Array.isArray(body)) return gone();
  const token = body.token;
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return gone();
  const tokenHash = await sha256Hex(token);

  const link = await env.DB.prepare(
    `SELECT l.account_id, l.client_id, l.show_money, l.show_people, l.show_descriptions, l.expires_at,
            c.name, c.color, c.is_personal, c.currency, c.budget_kind, c.budget_amount, c.budget_period,
            ${PLAN_SQL} AS plan
       FROM client_links l
       JOIN clients c ON c.id = l.client_id AND c.user_id = l.account_id AND c.archived_at IS NULL
       JOIN users u ON u.id = l.account_id AND u.account_id IS NULL
      WHERE l.token_hash = ?`,
  )
    .bind(tokenHash)
    .first<ViewRow>();
  if (!link) return gone();
  // A second budget per link (the first is per IP, see index.ts): one link opened from
  // many addresses cannot run the client's queries more than 120 times a minute.
  if (!(await allow(env.MCP_LIMITER, `share-link:${tokenHash}`))) return tooManyRequests();
  if (link.expires_at && Date.parse(link.expires_at) <= Date.now()) return gone();
  // Losing Pro turns the page off; the link stays and works again with Pro.
  if (!hasFeature({ plan: parsePlan(link.plan) }, "client_links")) return gone();

  const showMoney = link.show_money === 1;
  const tzOffsetMin = Math.max(-840, Math.min(840, Number(body.tzOffset ?? 0) || 0));
  const since = monthStart(tzOffsetMin);
  const acc = link.account_id;
  const cid = link.client_id;
  // The client's boards that are not private, as one SQL fragment (binds: acc, cid).
  const BOARDS = "SELECT id FROM boards WHERE user_id = ? AND client_id = ? AND private = 0";

  // The tasks the page lists, in board order: at most MAX_TASKS + 1 (binds: acc, cid).
  const LISTED = `(SELECT t.id, t.column_id, t.title, t.description, t.assignee_id, t.tracked_seconds, t.position,
             c.position AS col_pos FROM tasks t JOIN columns c ON c.id = t.column_id
      WHERE c.board_id IN (${BOARDS}) ORDER BY c.position, t.position, t.id LIMIT ${MAX_TASKS + 1})`;

  const [boards, columns, tasks, steps, allTime, monthTime] = await env.DB.batch([
    env.DB.prepare("SELECT id, name FROM boards WHERE user_id = ? AND client_id = ? AND private = 0 ORDER BY created_at, id").bind(acc, cid),
    env.DB.prepare(`SELECT id, board_id, name FROM columns WHERE board_id IN (${BOARDS}) ORDER BY position, id`).bind(acc, cid),
    env.DB.prepare(
      `SELECT t.id, t.column_id, t.title, ${link.show_descriptions === 1 ? "t.description" : "NULL"} AS description, t.assignee_id,
              t.tracked_seconds
         FROM ${LISTED} t ORDER BY t.col_pos, t.position, t.id`,
    ).bind(acc, cid),
    // Steps of the listed tasks only (their hours are stored on the task), so a view reads a bounded number of rows.
    env.DB.prepare(
      `SELECT i.task_id, COUNT(*) AS total, SUM(i.done) AS done
         FROM task_checklist_items i WHERE i.task_id IN (SELECT id FROM ${LISTED} lt) GROUP BY i.task_id`,
    ).bind(acc, cid),
    // All-time hours: the totals stored on the tasks (migrations/0029), not every entry.
    env.DB.prepare(
      `SELECT COALESCE(SUM(t.tracked_seconds), 0) AS secs
         FROM tasks t JOIN columns c ON c.id = t.column_id WHERE c.board_id IN (${BOARDS})`,
    ).bind(acc, cid),
    // This month: entries read login by login from the month's start (index on
    // user_id, started_at), so a view reads this month's entries, not all of them.
    // Finished time only. Billable rule as in Reports: a rate above 0, on a client
    // that is not a personal project.
    env.DB.prepare(
      `SELECT rate_currency AS currency, SUM(secs) AS secs,
              SUM(CASE WHEN rate > 0 THEN secs * rate ELSE 0 END) AS rate_secs
         FROM (SELECT te.duration_seconds AS secs, ${RATE_COLUMNS}
                 FROM users u CROSS JOIN time_entries te
                   ON te.user_id = u.id AND te.started_at >= ? AND te.ended_at IS NOT NULL
                 JOIN tasks t ON t.id = te.task_id
                 JOIN columns c ON c.id = t.column_id
                 JOIN clients cl ON cl.id = ?
                WHERE (u.id = ? OR u.account_id = ?) AND c.board_id IN (${BOARDS}))
        GROUP BY rate_currency`,
    ).bind(since, cid, acc, acc, acc, cid),
  ]);

  // All-time money reads every entry of the client: only when the owner shows money.
  const allMoneyRows = showMoney
    ? (
        await env.DB.prepare(
          `SELECT rate_currency AS currency, SUM(CASE WHEN rate > 0 THEN secs * rate ELSE 0 END) AS rate_secs
             FROM (SELECT te.duration_seconds AS secs, ${RATE_COLUMNS}
                     FROM time_entries te
                     JOIN tasks t ON t.id = te.task_id
                     JOIN columns c ON c.id = t.column_id
                     JOIN clients cl ON cl.id = ?
                    WHERE c.board_id IN (${BOARDS}) AND te.ended_at IS NOT NULL)
            GROUP BY rate_currency`,
        )
          .bind(cid, acc, cid)
          .all<{ currency: string | null; rate_secs: number }>()
      ).results
    : [];

  const names = new Map<string, string>();
  if (link.show_people) {
    // Display names only: an email is never shown to a client.
    const { results } = await env.DB.prepare(
      "SELECT id, display_name FROM users WHERE (id = ?1 OR account_id = ?1) AND display_name IS NOT NULL",
    )
      .bind(acc)
      .all<{ id: string; display_name: string }>();
    for (const u of results) names.set(u.id, u.display_name);
  }

  const billable = link.is_personal !== 1;
  const all = (allTime.results[0] as { secs: number } | undefined)?.secs ?? 0;
  let month = 0;
  const money = new Money();
  const monthMoney = new Money();
  let budgetRateSecs = 0;
  let budgetMonthRateSecs = 0;
  // Money adds secs x rate; feed it the products as "1 second at rate_secs".
  for (const r of monthTime.results as TimeRow[]) {
    month += r.secs;
    if (billable && r.currency) monthMoney.add(1, r.rate_secs, r.currency);
    if (r.currency === link.currency) budgetMonthRateSecs += r.rate_secs;
  }
  for (const r of allMoneyRows) {
    if (billable && r.currency) money.add(1, r.rate_secs, r.currency);
    if (r.currency === link.currency) budgetRateSecs += r.rate_secs;
  }

  const stepsBy = new Map<string, { total: number; done: number }>();
  for (const s of steps.results as { task_id: string; total: number; done: number }[]) stepsBy.set(s.task_id, s);

  type TaskRow = { id: string; column_id: string; title: string; description: string | null; assignee_id: string | null; tracked_seconds: number };
  const taskRows = tasks.results as TaskRow[];
  const truncated = taskRows.length > MAX_TASKS;
  const tasksBy = new Map<string, SharedTask[]>();
  for (const t of taskRows.slice(0, MAX_TASKS)) {
    const st = stepsBy.get(t.id);
    const task: SharedTask = {
      title: t.title,
      seconds: t.tracked_seconds,
      steps_done: st?.done ?? 0,
      steps_total: st?.total ?? 0,
      ...(link.show_descriptions === 1 ? { description: t.description } : {}),
      ...(link.show_people === 1 ? { assignee: (t.assignee_id && names.get(t.assignee_id)) || null } : {}),
    };
    const list = tasksBy.get(t.column_id) ?? [];
    list.push(task);
    tasksBy.set(t.column_id, list);
  }

  const colsBy = new Map<string, { name: string; tasks: SharedTask[] }[]>();
  for (const c of columns.results as { id: string; board_id: string; name: string }[]) {
    const list = colsBy.get(c.board_id) ?? [];
    list.push({ name: c.name, tasks: tasksBy.get(c.id) ?? [] });
    colsBy.set(c.board_id, list);
  }

  let budget: SharedView["budget"] = null;
  if (link.budget_kind && link.budget_amount !== null) {
    const period = link.budget_period === "month" ? "month" : "total";
    if (link.budget_kind === "hours") {
      budget = { kind: "hours", period, limit: link.budget_amount, spent: period === "month" ? month : all };
    } else if (showMoney) {
      const rs = period === "month" ? budgetMonthRateSecs : budgetRateSecs;
      budget = { kind: "money", period, limit: link.budget_amount, spent: Math.round(rs / 3600), currency: link.currency };
    }
  }

  const amounts = (m: Money): MoneyAmount[] => m.amounts().filter((a) => a.amount_minor > 0);
  const view: SharedView = {
    client: { name: link.name, color: link.color },
    generated_at: nowIso(),
    month_start: since,
    totals: {
      seconds: all,
      month_seconds: month,
      ...(showMoney ? { amounts: amounts(money), month_amounts: amounts(monthMoney) } : {}),
    },
    budget,
    boards: (boards.results as { id: string; name: string }[]).map((b) => ({ name: b.name, columns: colsBy.get(b.id) ?? [] })),
    truncated,
  };
  return json(view, { headers: PUBLIC_HEADERS });
}
