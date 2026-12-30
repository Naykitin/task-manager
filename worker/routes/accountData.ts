// Account data rights (GDPR art. 17 and 20): export everything as JSON, and
// delete the account (owner) or one's own login (member/viewer).
//
// Exports list columns explicitly (an allowlist): a new secret column must
// never reach an export just because someone forgot to exclude it.
import type { Env } from "../env.ts";
import { clearSessionCookie, hasUsablePassword, type Identity, sessionIsRecent, verifyPassword } from "../auth.ts";
import { redactMoney, visibleBoards } from "../permissions.ts";
import { allow, tooManyRequests } from "../ratelimit.ts";
import { HttpError, json, nowIso, readJson, requireString } from "../util.ts";
import { removeMemberLogin } from "./members.ts";

/** A login without a password must have signed in within minutes to confirm deletion. */
export const REAUTH_WITH_GOOGLE =
  "Sign in with Google again to confirm: log out, choose Continue with Google, then delete from Settings within 10 minutes.";
import { cancelForDeletion, deletionTombstones } from "../lib/billing.ts";
import { purgeOldDeletedIds } from "../lib/deletedAccounts.ts";
import { teamActivityEnabled } from "../lib/flags.ts";
import {
  accountDeletionRecipients,
  inBackground,
  memberLoginInfo,
  notifyAccountDeleted,
  notifyMemberLoginGone,
} from "../lib/notifications.ts";

export const EXPORT_VERSION = 1;

/** Every login of the account: the owner and their members/viewers. */
const ACCOUNT_USERS = "SELECT id FROM users WHERE id = ?1 OR account_id = ?1";
const ACCOUNT_BOARDS = "SELECT id FROM boards WHERE user_id = ?1";
const ACCOUNT_COLUMNS = `SELECT id FROM columns WHERE board_id IN (${ACCOUNT_BOARDS})`;
const ACCOUNT_TASKS = `SELECT id FROM tasks WHERE column_id IN (${ACCOUNT_COLUMNS})`;
const ACCOUNT_CLIENTS = "SELECT id FROM clients WHERE user_id = ?1";

async function rows(env: Env, sql: string, ...binds: unknown[]): Promise<Record<string, unknown>[]> {
  const { results } = await env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>();
  return results;
}

const SETTINGS_COLUMNS = `user_id, voice_enabled, auto_stop_hours, anthropic_key_last4, updated_at,
  pomo_focus_min, pomo_short_min, pomo_long_min, pomo_long_every, pomo_auto_start, members_see_money, members_see_activity, parallel_timers`;
const API_KEY_COLUMNS = "id, user_id, name, key_prefix, scopes, created_at, last_used_at, revoked_at";
const EMAIL_PREFS_COLUMNS = "security_alerts, timer_running, timer_hours, onboarding_tips, budget_alerts, updated_at";
/**
 * welcome_email_at / getting_started_email_at: when those emails went out (lib/onboarding.ts);
 * budget_alerts_checked_at: when the hourly job last checked the account's budgets (lib/budgetAlerts.ts).
 */
const USER_COLUMNS = `id, email, created_at, account_id, role, viewer_scope, onboarded_at, email_verified_at, display_name, avatar,
  avatar_tone, welcome_email_at, getting_started_email_at, budget_alerts_checked_at`;
/** budget_alert_80 / _100: which budget alert emails were sent (lib/budgetAlerts.ts). */
const BUDGET_ALERT_COLUMNS = "budget_alert_80, budget_alert_100";
/** device_hash: SHA-256 of "browser family + OS" (lib/notifications.ts deviceHash). */
const LOGIN_DEVICE_COLUMNS = "device_hash, first_seen_at, last_seen_at";
/** "Continue with Google" links (routes/google.ts): subject is Google's id for the person. */
const SIGN_IN_COLUMNS = "provider, subject, email, created_at";

/** Everything the account holds. Owner only. */
async function exportWholeAccount(env: Env, accountId: string) {
  const a = accountId;
  return {
    users: await rows(
      env,
      `SELECT ${USER_COLUMNS} FROM users WHERE id IN (${ACCOUNT_USERS}) ORDER BY created_at`,
      a,
    ),
    settings: await rows(env, `SELECT ${SETTINGS_COLUMNS} FROM user_settings WHERE user_id IN (${ACCOUNT_USERS})`, a),
    plan_grants: await rows(
      env,
      "SELECT plan, reason, expires_at, created_at, revoked_at FROM plan_grants WHERE account_id = ?1 ORDER BY created_at",
      a,
    ),
    subscriptions: await rows(
      env,
      "SELECT id, customer_id, status, plan, price_id, interval, period_ends_at, cancel_at, created_at FROM billing_subscriptions WHERE account_id = ?1 ORDER BY created_at",
      a,
    ),
    checkouts: await rows(
      env,
      "SELECT price_id, customer_id, transaction_id, created_at FROM billing_checkouts WHERE account_id = ?1 ORDER BY created_at",
      a,
    ),
    terms_acceptances: await rows(
      env,
      `SELECT user_id, version, accepted_at FROM terms_acceptances WHERE user_id IN (${ACCOUNT_USERS}) ORDER BY accepted_at`,
      a,
    ),
    clients: await rows(
      env,
      `SELECT id, name, color, is_personal, rate_minor, currency, archived_at, budget_kind, budget_amount, budget_period, ${BUDGET_ALERT_COLUMNS}, created_at
         FROM clients WHERE user_id = ?1 ORDER BY created_at`,
      a,
    ),
    viewer_clients: await rows(env, `SELECT user_id, client_id FROM viewer_clients WHERE user_id IN (${ACCOUNT_USERS})`, a),
    // The options only: the link itself (hash, encrypted copy) is a credential.
    client_links: await rows(
      env,
      "SELECT client_id, show_money, show_people, show_descriptions, expires_at, created_at FROM client_links WHERE account_id = ?1 ORDER BY created_at",
      a,
    ),
    boards: await rows(
      env,
      `SELECT id, name, client_id, pomodoro_enabled, private, budget_kind, budget_amount, budget_period, ${BUDGET_ALERT_COLUMNS}, created_at
         FROM boards WHERE user_id = ?1 ORDER BY created_at`,
      a,
    ),
    columns: await rows(
      env,
      `SELECT id, board_id, name, position FROM columns WHERE id IN (${ACCOUNT_COLUMNS}) ORDER BY board_id, position`,
      a,
    ),
    tasks: await rows(
      env,
      `SELECT id, column_id, title, description, position, created_at, updated_at, source, origin_voice_note_id, assignee_id
         FROM tasks WHERE id IN (${ACCOUNT_TASKS}) ORDER BY column_id, position`,
      a,
    ),
    checklist_items: await rows(
      env,
      `SELECT id, task_id, text, done, position, created_at FROM task_checklist_items
        WHERE task_id IN (${ACCOUNT_TASKS}) ORDER BY task_id, position`,
      a,
    ),
    task_links: await rows(
      env,
      `SELECT id, from_task_id, to_task_id, relation_type, created_at FROM task_links
        WHERE from_task_id IN (${ACCOUNT_TASKS}) OR to_task_id IN (${ACCOUNT_TASKS})`,
      a,
    ),
    time_entries: await rows(
      env,
      // Running entries are left out while colleagues' activity is switched off
      // (lib/flags.ts): the export must not show who is tracking what right now.
      `SELECT id, task_id, user_id, started_at, ended_at, duration_seconds, rate_minor, currency
         FROM time_entries WHERE task_id IN (${ACCOUNT_TASKS}) AND (?2 = 1 OR ended_at IS NOT NULL OR user_id = ?1)
        ORDER BY started_at`,
      a,
      teamActivityEnabled(env) ? 1 : 0,
    ),
    pomodoros: await rows(
      env,
      `SELECT id, user_id, task_id, completed_at FROM pomodoro_done WHERE task_id IN (${ACCOUNT_TASKS}) ORDER BY completed_at`,
      a,
    ),
    voice_notes: await rows(
      env,
      "SELECT id, audio_url, transcript, status, created_at, reviewed_at FROM voice_notes WHERE user_id = ?1 ORDER BY created_at",
      a,
    ),
    // Credentials and AI activity are the owner's own only: members' keys, apps and
    // their use belong to each login (in its own export), and would otherwise give the
    // owner a record of when each member worked with an assistant.
    api_keys: await rows(env, `SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE user_id = ?1`, a),
    oauth_grants: await rows(
      env,
      `SELECT t.id, c.client_name, t.device_name, t.scopes, t.created_at, t.last_used_at, t.revoked_at
         FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.client_id = t.client_id
        WHERE t.user_id = ?1`,
      a,
    ),
    mcp_activity: await rows(
      env,
      "SELECT source, tool, ok, error, created_at FROM mcp_audit_log WHERE user_id = ?1 ORDER BY created_at",
      a,
    ),
    // The owner's own devices only: members' sign-in times are theirs (their own export),
    // not account data (an owner must not get a record of when each member was active).
    sessions: await rows(
      env,
      "SELECT created_at, last_seen_at, user_agent, revoked_at, persistent FROM sessions WHERE user_id = ?1 ORDER BY created_at",
      a,
    ),
    // Email switches and known sign-in devices are per login: the owner's own here,
    // each member's in their own export.
    email_prefs: await rows(env, `SELECT ${EMAIL_PREFS_COLUMNS} FROM email_prefs WHERE user_id = ?1`, a),
    login_devices: await rows(env, `SELECT ${LOGIN_DEVICE_COLUMNS} FROM login_devices WHERE user_id = ?1 ORDER BY first_seen_at`, a),
    // Sign-in methods are per login too (members' in their own export).
    sign_in_methods: await rows(env, `SELECT ${SIGN_IN_COLUMNS} FROM user_identities WHERE user_id = ?1 ORDER BY created_at`, a),
  };
}

/** A member's or viewer's own data. Money follows the owner's setting. */
async function exportOwnLogin(env: Env, who: Identity) {
  const me = who.actorId;
  const vis = visibleBoards(who, "b");
  return redactMoney(who, {
    users: await rows(env, `SELECT ${USER_COLUMNS} FROM users WHERE id = ?1`, me),
    settings: await rows(env, `SELECT ${SETTINGS_COLUMNS} FROM user_settings WHERE user_id = ?1`, me),
    terms_acceptances: await rows(
      env,
      "SELECT version, accepted_at FROM terms_acceptances WHERE user_id = ?1 ORDER BY accepted_at",
      me,
    ),
    // The hours are the caller's own data; the task title only when the caller
    // can still see the board (a viewer may have been narrowed since).
    time_entries: await rows(
      env,
      `SELECT e.id, e.task_id, CASE WHEN b.id IS NOT NULL THEN t.title END AS task_title,
              e.started_at, e.ended_at, e.duration_seconds, e.rate_minor, e.currency
         FROM time_entries e
         LEFT JOIN tasks t ON t.id = e.task_id
         LEFT JOIN columns c ON c.id = t.column_id
         LEFT JOIN boards b ON b.id = c.board_id AND ${vis.sql}
        WHERE e.user_id = ? ORDER BY e.started_at`,
      ...vis.binds,
      me,
    ),
    pomodoros: await rows(env, "SELECT id, task_id, completed_at FROM pomodoro_done WHERE user_id = ?1 ORDER BY completed_at", me),
    api_keys: await rows(env, `SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE user_id = ?1`, me),
    oauth_grants: await rows(
      env,
      `SELECT t.id, c.client_name, t.device_name, t.scopes, t.created_at, t.last_used_at, t.revoked_at
         FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.client_id = t.client_id WHERE t.user_id = ?1`,
      me,
    ),
    mcp_activity: await rows(
      env,
      "SELECT source, tool, ok, error, created_at FROM mcp_audit_log WHERE user_id = ?1 ORDER BY created_at",
      me,
    ),
    // Voice notes this login dictated: theirs to see (right of access), even though they
    // stay with the account (they are its work data, like the tasks made from them).
    voice_notes: await rows(
      env,
      "SELECT id, transcript, status, created_at, reviewed_at FROM voice_notes WHERE author_id = ?1 ORDER BY created_at",
      me,
    ),
    sessions: await rows(env, "SELECT created_at, last_seen_at, user_agent, revoked_at, persistent FROM sessions WHERE user_id = ?1 ORDER BY created_at", me),
    email_prefs: await rows(env, `SELECT ${EMAIL_PREFS_COLUMNS} FROM email_prefs WHERE user_id = ?1`, me),
    login_devices: await rows(env, `SELECT ${LOGIN_DEVICE_COLUMNS} FROM login_devices WHERE user_id = ?1 ORDER BY first_seen_at`, me),
    sign_in_methods: await rows(env, `SELECT ${SIGN_IN_COLUMNS} FROM user_identities WHERE user_id = ?1 ORDER BY created_at`, me),
  });
}

/** GET /api/account/export - a JSON file with all of the caller's data. */
export async function exportAccount(who: Identity, env: Env): Promise<Response> {
  if (!(await allow(env.AUTH_LIMITER, `export:${who.actorId}`))) return tooManyRequests();
  const scope = who.role === "owner" ? "account" : "login";
  const data = who.role === "owner" ? await exportWholeAccount(env, who.accountId) : await exportOwnLogin(env, who);
  const exportedAt = nowIso();
  const body = JSON.stringify({ export_version: EXPORT_VERSION, exported_at: exportedAt, scope, ...data }, null, 2);
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="account-export-${exportedAt.slice(0, 10)}.json"`,
      "cache-control": "no-store",
    },
  });
}

/** GET /api/account/deletion-summary - what "Delete account" will remove. */
export async function deletionSummary(who: Identity, env: Env): Promise<Response> {
  if (who.role === "owner") {
    const row = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM boards WHERE user_id = ?1) AS boards,
              (SELECT COUNT(*) FROM (${ACCOUNT_TASKS})) AS tasks,
              (SELECT COUNT(*) FROM time_entries WHERE task_id IN (${ACCOUNT_TASKS})) AS time_entries,
              (SELECT COUNT(*) FROM clients WHERE user_id = ?1) AS clients,
              (SELECT COUNT(*) FROM users WHERE account_id = ?1) AS members`,
    )
      .bind(who.accountId)
      .first<Record<string, number>>();
    return json({ scope: "account", ...row });
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS time_entries FROM time_entries WHERE user_id = ?1")
    .bind(who.actorId)
    .first<{ time_entries: number }>();
  return json({ scope: "login", time_entries: row?.time_entries ?? 0 });
}

/**
 * Deletes the owner's whole account: every member and viewer, all content,
 * time, clients, settings, keys, tokens and logs, in one batch (D1 does not
 * reliably cascade, and foreign keys are enforced, so children go first).
 * The ids of the deleted logins are kept in deleted_accounts so a restored
 * backup can be cleaned again.
 *
 * A live subscription must be cancelled at Paddle BEFORE this runs: lib/billing.ts
 * cancelForDeletion in the app, a refusal in the operator CLI.
 */
export async function deleteWholeAccount(env: Env, accountId: string): Promise<void> {
  const now = nowIso();
  const s = (sql: string) => env.DB.prepare(sql).bind(accountId);
  await env.DB.batch([
    s(`DELETE FROM pomodoro_sessions WHERE user_id IN (${ACCOUNT_USERS}) OR task_id IN (${ACCOUNT_TASKS})`),
    s(`DELETE FROM pomodoro_done WHERE user_id IN (${ACCOUNT_USERS}) OR task_id IN (${ACCOUNT_TASKS})`),
    s(`DELETE FROM time_entries WHERE user_id IN (${ACCOUNT_USERS}) OR task_id IN (${ACCOUNT_TASKS})`),
    s(`DELETE FROM task_checklist_items WHERE task_id IN (${ACCOUNT_TASKS})`),
    s(`DELETE FROM task_links WHERE from_task_id IN (${ACCOUNT_TASKS}) OR to_task_id IN (${ACCOUNT_TASKS})`),
    s(`DELETE FROM tasks WHERE id IN (${ACCOUNT_TASKS})`),
    s(`DELETE FROM columns WHERE board_id IN (${ACCOUNT_BOARDS})`),
    s("DELETE FROM boards WHERE user_id = ?1"),
    s(`DELETE FROM viewer_clients WHERE user_id IN (${ACCOUNT_USERS}) OR client_id IN (${ACCOUNT_CLIENTS})`),
    s("DELETE FROM client_links WHERE account_id = ?1"),
    s("DELETE FROM clients WHERE user_id = ?1"),
    s(`DELETE FROM voice_notes WHERE user_id IN (${ACCOUNT_USERS})`),
    s(`DELETE FROM api_keys WHERE user_id IN (${ACCOUNT_USERS})`),
    s(`DELETE FROM oauth_tokens WHERE user_id IN (${ACCOUNT_USERS})`),
    s(`DELETE FROM oauth_codes WHERE user_id IN (${ACCOUNT_USERS})`),
    s(`DELETE FROM mcp_audit_log WHERE user_id IN (${ACCOUNT_USERS})`),
    s(`DELETE FROM sessions WHERE user_id IN (${ACCOUNT_USERS})`),
    // "Continue with Google" links (routes/google.ts).
    s(`DELETE FROM user_identities WHERE user_id IN (${ACCOUNT_USERS})`),
    // Reset and verification links: credentials, never exported.
    s(`DELETE FROM email_tokens WHERE user_id IN (${ACCOUNT_USERS})`),
    // Email switches and known sign-in devices. (email_recipient_counts is keyed by an
    // address hash, holds no login id and expires in two days: it must survive this.)
    s(`DELETE FROM email_prefs WHERE user_id IN (${ACCOUNT_USERS})`),
    s(`DELETE FROM login_devices WHERE user_id IN (${ACCOUNT_USERS})`),
    s(`DELETE FROM user_settings WHERE user_id IN (${ACCOUNT_USERS})`),
    s(`DELETE FROM terms_acceptances WHERE user_id IN (${ACCOUNT_USERS})`),
    s("DELETE FROM plan_grants WHERE account_id = ?1"),
    deletionTombstones(env, accountId, now),
    s("DELETE FROM billing_subscriptions WHERE account_id = ?1"),
    s("DELETE FROM billing_checkouts WHERE account_id = ?1"),
    purgeOldDeletedIds(env, now),
    env.DB.prepare(`INSERT OR IGNORE INTO deleted_accounts (id, deleted_at) SELECT id, ?2 FROM (${ACCOUNT_USERS})`).bind(
      accountId,
      now,
    ),
    // Members reference the owner (users.account_id), so they go first.
    s("DELETE FROM users WHERE account_id = ?1"),
    s("DELETE FROM users WHERE id = ?1"),
  ]);
}

/**
 * POST /api/account/delete - { password, confirm: "DELETE" }
 * Owner: deletes the whole account. Member/viewer: deletes only their own
 * login; the hours they tracked stay in the account under the owner.
 */
export async function deleteAccount(req: Request, who: Identity, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (!(await allow(env.AUTH_LIMITER, `pwcheck:${who.actorId}`))) return tooManyRequests(); // the same budget as the password change
  const body = await readJson<{ password?: unknown; confirm?: unknown }>(req);
  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
    .bind(who.actorId)
    .first<{ password_hash: string }>();
  if (!row) throw new HttpError(401, "Not authenticated");
  if (hasUsablePassword(row.password_hash)) {
    const password = requireString(body.password, "password", { max: 200 });
    if (body.confirm !== "DELETE") throw new HttpError(400, 'Type DELETE to confirm');
    if (!(await verifyPassword(password, row.password_hash))) throw new HttpError(403, "Password is incorrect");
  } else {
    // A login without a password (Continue with Google) confirms by having just signed
    // in on this device (auth.ts sessionIsRecent); the app offers to sign in again.
    if (body.confirm !== "DELETE") throw new HttpError(400, 'Type DELETE to confirm');
    if (!(await sessionIsRecent(env, who))) throw new HttpError(403, REAUTH_WITH_GOOGLE, "reauth_required");
  }

  // The addresses to tell are read before the rows go; the emails go out after.
  if (who.role === "owner") {
    // Throws (and nothing is deleted) when Paddle cannot confirm the end of the subscription.
    await cancelForDeletion(env, who.accountId);
    const recipients = await accountDeletionRecipients(env, who.accountId);
    await deleteWholeAccount(env, who.accountId);
    await inBackground(ctx, () => notifyAccountDeleted(env, recipients, req));
  } else {
    const info = await memberLoginInfo(env, who.actorId, who.accountId);
    await removeMemberLogin(env, who.actorId, who.accountId);
    if (info) await inBackground(ctx, () => notifyMemberLoginGone(env, info, "self", req));
  }
  return json({ ok: true }, { headers: { "Set-Cookie": clearSessionCookie() } });
}
