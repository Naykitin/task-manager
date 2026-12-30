// SQL of the admin CLI (pure, so the tests run it against a real D1).
// Lookups return ids, dates and counts only: never task, client or note content.
import { literal, recordingDb, type Recorded, render } from "./sql.ts";
import { deleteWholeAccount } from "../../worker/routes/accountData.ts";
import { removeMemberLogin } from "../../worker/routes/members.ts";
import type { Env } from "../../worker/env.ts";
import { PLAN_SQL } from "../../worker/plan.ts";

/** The account an id's data lives in: the owner's id. */
const ACCOUNT_OF = (u: string) => `COALESCE(${u}.account_id, ${u}.id)`;
const ACCOUNT_TASKS = (acct: string) =>
  `SELECT t.id, t.updated_at FROM tasks t JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id WHERE b.user_id = ${acct}`;

/** One login by email, with counts and the time of its account's last activity. */
export function findSql(email: string): string {
  const e = literal(email.trim().toLowerCase());
  return `SELECT u.id, u.email, u.created_at, COALESCE(u.role, 'owner') AS role, u.account_id,
  (SELECT COUNT(*) FROM users m WHERE m.account_id = u.id) AS members,
  (SELECT COUNT(*) FROM boards WHERE user_id = ${ACCOUNT_OF("u")}) AS boards,
  (SELECT COUNT(*) FROM (${ACCOUNT_TASKS(ACCOUNT_OF("u"))})) AS tasks,
  (SELECT COUNT(*) FROM clients WHERE user_id = ${ACCOUNT_OF("u")}) AS clients,
  (SELECT COUNT(*) FROM time_entries WHERE user_id = u.id) AS time_entries,
  (SELECT COUNT(*) FROM api_keys WHERE user_id = u.id AND revoked_at IS NULL) AS api_keys,
  (SELECT COUNT(*) FROM oauth_tokens WHERE user_id = u.id AND revoked_at IS NULL AND scopes <> 'app') AS ai_connections,
  (SELECT group_concat(version || ' ' || accepted_at, ', ') FROM terms_acceptances WHERE user_id = u.id) AS terms,
  ${PLAN_SQL} AS plan,
  (SELECT group_concat(g.plan || ' ' || g.reason || ' until ' || COALESCE(g.expires_at, 'forever'), ', ')
     FROM plan_grants g WHERE g.account_id = ${ACCOUNT_OF("u")} AND g.revoked_at IS NULL
       AND (g.expires_at IS NULL OR g.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) AS grants,
  (SELECT COUNT(*) FROM billing_subscriptions s WHERE s.account_id = u.id AND s.status <> 'canceled') AS open_subscriptions,
  (SELECT MAX(x) FROM (
     SELECT MAX(e.started_at) AS x FROM time_entries e JOIN users v ON v.id = e.user_id WHERE ${ACCOUNT_OF("v")} = ${ACCOUNT_OF("u")}
     UNION ALL SELECT MAX(updated_at) FROM (${ACCOUNT_TASKS(ACCOUNT_OF("u"))})
     UNION ALL SELECT MAX(k.last_used_at) FROM api_keys k JOIN users v ON v.id = k.user_id WHERE ${ACCOUNT_OF("v")} = ${ACCOUNT_OF("u")}
     UNION ALL SELECT MAX(t.last_used_at) FROM oauth_tokens t JOIN users v ON v.id = t.user_id WHERE ${ACCOUNT_OF("v")} = ${ACCOUNT_OF("u")}
  )) AS last_activity
FROM users u
WHERE u.email = ${e}`;
}

/** Accounts (owner ids) with any activity since `since` (an SQL expression). */
function activeAccounts(since: string): string {
  return `SELECT COUNT(*) FROM (
    SELECT ${ACCOUNT_OF("u")} AS acct FROM time_entries e JOIN users u ON u.id = e.user_id WHERE e.started_at >= ${since}
    UNION SELECT b.user_id FROM tasks t JOIN columns c ON c.id = t.column_id JOIN boards b ON b.id = c.board_id WHERE t.updated_at >= ${since}
    UNION SELECT ${ACCOUNT_OF("u")} FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.last_used_at >= ${since}
    UNION SELECT ${ACCOUNT_OF("u")} FROM oauth_tokens t JOIN users u ON u.id = t.user_id WHERE t.last_used_at >= ${since}
  )`;
}

const AGO = (days: number) => `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${days} days')`;

/** Totals and recent numbers. Counts only. */
export function statsSql(): string {
  return `SELECT
  (SELECT COUNT(*) FROM users WHERE account_id IS NULL) AS accounts,
  (SELECT COUNT(*) FROM users WHERE account_id IS NOT NULL) AS member_logins,
  (SELECT COUNT(*) FROM users WHERE account_id IS NULL AND created_at >= ${AGO(7)}) AS new_accounts_7d,
  (SELECT COUNT(*) FROM users WHERE account_id IS NULL AND created_at >= ${AGO(30)}) AS new_accounts_30d,
  (${activeAccounts(AGO(7))}) AS active_accounts_7d,
  (${activeAccounts(AGO(30))}) AS active_accounts_30d,
  (SELECT COUNT(*) FROM deleted_accounts WHERE deleted_at >= ${AGO(30)}) AS deleted_logins_30d,
  (SELECT COUNT(*) FROM user_settings WHERE voice_enabled = 1) AS voice_inbox_on,
  (SELECT COUNT(DISTINCT user_id) FROM voice_notes WHERE created_at >= ${AGO(30)}) AS voice_accounts_30d,
  (SELECT COUNT(*) FROM voice_notes WHERE created_at >= ${AGO(30)}) AS voice_notes_30d`;
}

/** New accounts per ISO-ish week (Monday start) for the last 8 weeks. */
export function weeklySql(): string {
  return `SELECT strftime('%Y-%m-%d', created_at, 'weekday 1', '-7 days') AS week_of, COUNT(*) AS new_accounts
FROM users WHERE account_id IS NULL AND created_at >= ${AGO(56)}
GROUP BY week_of ORDER BY week_of`;
}

/** Operator log entries are kept two years (ids only), then dropped. */
export const AUDIT_RETENTION_DAYS = 730;

/** An audit row, plus dropping rows past the retention (two statements). */
export function auditSql(action: string, targetId: string | null, detail: string | null = null): string {
  return `INSERT INTO admin_audit (action, target_id, detail) VALUES (${literal(action)}, ${literal(targetId)}, ${literal(detail)});
DELETE FROM admin_audit WHERE at < ${AGO(AUDIT_RETENTION_DAYS)}`;
}

export function auditLogSql(limit = 30): string {
  return `SELECT at, action, target_id, detail FROM admin_audit ORDER BY id DESC LIMIT ${Math.trunc(limit)}`;
}

/**
 * The exact statements the app runs to delete an owner's whole account
 * (deleteWholeAccount) or one member/viewer login (removeMemberLogin), rendered
 * as plain SQL. `now` is fixed by the caller so the script is reproducible.
 */
export async function deletionStatements(
  target: { id: string; account_id: string | null },
): Promise<Recorded[]> {
  // removeMemberLogin first stops the member's running timer (a read); its
  // batch closes any open timer again, so "none running" is safe to record.
  const { db, statements } = recordingDb(
    target.account_id !== null ? [/FROM time_entries WHERE user_id = \? AND ended_at IS NULL/] : [],
  );
  const env = { DB: db } as unknown as Env;
  if (target.account_id === null) await deleteWholeAccount(env, target.id);
  else await removeMemberLogin(env, target.id, target.account_id);
  return statements;
}

export function renderAll(statements: Recorded[]): string[] {
  return statements.map((s) => render(s.sql, s.args).trim());
}

// ---- Plans -----------------------------------------------------------------

export const GRANT_PLANS = ["pro", "team"] as const;
export const GRANT_REASONS = ["owner", "tester", "promo", "referral", "early_user", "support"] as const;
export type GrantPlan = (typeof GRANT_PLANS)[number];
export type GrantReason = (typeof GRANT_REASONS)[number];

/** A plan grant for an owner's account; `expiresAt` null = forever. */
export function grantSql(
  accountId: string,
  plan: GrantPlan,
  reason: GrantReason,
  expiresAt: string | null,
  id: string = crypto.randomUUID(),
): string {
  if (!GRANT_PLANS.includes(plan)) throw new Error(`unknown plan ${plan}`);
  if (!GRANT_REASONS.includes(reason)) throw new Error(`unknown reason ${reason}`);
  return `INSERT INTO plan_grants (id, account_id, plan, reason, expires_at)
VALUES (${literal(id)}, ${literal(accountId)}, ${literal(plan)}, ${literal(reason)}, ${literal(expiresAt)})`;
}

/** Ends every active grant of an account now (rows are kept for the history). */
export function revokeSql(accountId: string): string {
  return `UPDATE plan_grants SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE account_id = ${literal(accountId)} AND revoked_at IS NULL`;
}

/** Accounts per current plan. Counts only. */
export function planCountsSql(): string {
  return `SELECT plan, COUNT(*) AS accounts FROM (SELECT ${PLAN_SQL} AS plan FROM users u WHERE u.account_id IS NULL)
GROUP BY plan ORDER BY plan`;
}

/** "YYYY-MM-DD" -> the end of that day in UTC, as stored in expires_at. */
export function untilToIso(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("--until needs a date like 2027-06-01");
  const d = new Date(`${day}T23:59:59.999Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day) throw new Error(`not a date: ${day}`);
  if (d.getTime() <= Date.now()) throw new Error("--until must be in the future");
  return d.toISOString();
}
