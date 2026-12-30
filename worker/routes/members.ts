import { closeActorSockets } from "../lib/live.ts";
import type { Env } from "../env.ts";
import type { AccountMember } from "../../shared/types.ts";
import { hashPassword, type Identity } from "../auth.ts";
import { requireCan } from "../permissions.ts";
import { PEOPLE_LIMIT } from "../../shared/plans.ts";
import { PEOPLE_COUNT, peopleLimitError, requirePersonSlot, requirePlan } from "../plan.ts";
import { HttpError, isUniqueViolation, json, newId, nowIso, readJson, requireString, NEW_PASSWORD_RULES } from "../util.ts";
import { EMAIL_RE } from "./auth.ts";
import { stopRunningForUser } from "./timer.ts";
import { stopTimersOutsideScope } from "../lib/scope.ts";
import { purgeOldDeletedIds } from "../lib/deletedAccounts.ts";
import { requireVerifiedOwner } from "../verification.ts";
import {
  inBackground,
  memberLoginInfo,
  notifyMemberAdded,
  notifyMemberLoginGone,
  notifyMemberRoleChanged,
} from "../lib/notifications.ts";

// Account members: extra logins that work inside the owner's account, as a
// member (works on the boards they may see) or a viewer (read-only). Either can
// be limited to some clients (viewer_scope 'selected' + viewer_clients) or see
// all of them; a member's NULL scope means "all", a viewer's means "selected". Every endpoint here is owner-only (anyone else gets 403).

const MAX_CLIENT_IDS = 200;

interface MemberRow {
  id: string;
  email: string;
  display_name: string | null;
  created_at: string;
  role: string | null;
  viewer_scope: string | null;
}

/** The members of the account (optionally one), with a viewer's client list. */
async function loadMembers(env: Env, accountId: string, onlyId?: string): Promise<AccountMember[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, email, display_name, created_at, role, viewer_scope FROM users
      WHERE account_id = ?1 ${onlyId ? "AND id = ?2" : ""} ORDER BY created_at ASC`,
  )
    .bind(...(onlyId ? [accountId, onlyId] : [accountId]))
    .all<MemberRow>();
  const links = await env.DB.prepare(
    `SELECT vc.user_id, vc.client_id FROM viewer_clients vc
       JOIN users u ON u.id = vc.user_id WHERE u.account_id = ?`,
  )
    .bind(accountId)
    .all<{ user_id: string; client_id: string }>();
  const byUser = new Map<string, string[]>();
  for (const l of links.results) {
    const arr = byUser.get(l.user_id) ?? [];
    arr.push(l.client_id);
    byUser.set(l.user_id, arr);
  }
  return results.map((r): AccountMember => {
    const viewer = r.role !== "member"; // fail closed, same as identityFromRow
    const scope = viewer
      ? r.viewer_scope === "all"
        ? "all"
        : "selected"
      : r.viewer_scope === "selected"
        ? "selected"
        : "all";
    return {
      id: r.id,
      email: r.email,
      name: r.display_name ?? null,
      created_at: r.created_at,
      role: viewer ? "viewer" : "member",
      viewer_scope: scope,
      client_ids: scope === "selected" ? (byUser.get(r.id) ?? []) : [],
    };
  });
}

function parseRole(v: unknown): "member" | "viewer" {
  if (v !== "member" && v !== "viewer") {
    throw new HttpError(400, "role must be member or viewer");
  }
  return v;
}

function parseScope(v: unknown): "all" | "selected" {
  if (v !== "all" && v !== "selected") {
    throw new HttpError(400, "viewer_scope must be all or selected");
  }
  return v;
}

/** client_ids: an array of ids of clients that exist in this account (deduplicated). */
async function parseClientIds(env: Env, accountId: string, v: unknown): Promise<string[]> {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new HttpError(400, "client_ids must be an array of client ids");
  }
  const ids = [...new Set(v as string[])];
  if (ids.length > MAX_CLIENT_IDS) throw new HttpError(400, `At most ${MAX_CLIENT_IDS} clients`);
  if (ids.length === 0) return ids;
  const { results } = await env.DB.prepare("SELECT id FROM clients WHERE user_id = ?")
    .bind(accountId)
    .all<{ id: string }>();
  const known = new Set(results.map((r) => r.id));
  if (ids.some((id) => !known.has(id))) throw new HttpError(404, "Client not found");
  return ids;
}

/** Only while the login has `role`: a refused change of role (peopleLimitError) leaves its clients alone. */
function clientLinkStmts(env: Env, userId: string, role: string, ids: string[]): D1PreparedStatement[] {
  return ids.map((cid) =>
    env.DB.prepare("INSERT INTO viewer_clients (user_id, client_id) SELECT id, ? FROM users WHERE id = ? AND role = ?").bind(cid, userId, role),
  );
}

/** GET /api/account/members */
export async function listMembers(who: Identity, env: Env): Promise<Response> {
  requireCan(who, "account:manage");
  return json({ members: await loadMembers(env, who.accountId) });
}

/**
 * POST /api/account/members - { email, password, role?, viewer_scope?, client_ids? }.
 * role defaults to "member". A viewer gets viewer_scope "all" or "selected"
 * (default "selected", which with no client_ids sees nothing).
 */
export async function createMember(req: Request, who: Identity, env: Env, ctx?: ExecutionContext): Promise<Response> {
  requireCan(who, "account:manage");
  requirePlan(who, "members");
  // A squatted address (someone else's email) cannot build a team (verification.ts).
  requireVerifiedOwner(env, who, "adding people");
  const body = await readJson<{
    email?: string;
    password?: string;
    role?: unknown;
    viewer_scope?: unknown;
    client_ids?: unknown;
  }>(req);
  const email = requireString(body.email, "email", { max: 254 }).toLowerCase();
  const password = requireString(body.password, "password", NEW_PASSWORD_RULES);
  if (!EMAIL_RE.test(email)) throw new HttpError(400, "Please enter a valid email address");
  const role = body.role === undefined ? "member" : parseRole(body.role);
  // A viewer defaults to "selected" (nothing until clients are listed), a member to "all".
  const scope =
    body.viewer_scope === undefined
      ? role === "viewer"
        ? "selected"
        : "all"
      : parseScope(body.viewer_scope);
  const clientIds =
    scope === "selected" && body.client_ids !== undefined
      ? await parseClientIds(env, who.accountId, body.client_ids)
      : [];

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
    .bind(email)
    .first();
  if (existing) throw new HttpError(409, "An account with that email already exists");

  if (role === "member") await requirePersonSlot(env, who);
  const id = newId();
  // account_id is always the OWNER's id: members never nest.
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, email, password_hash, account_id, role, viewer_scope)
         SELECT ?, ?, ?, ?, ?, ? WHERE ? = 'viewer' OR ${PEOPLE_COUNT} < ?`,
      ).bind(
        id,
        email,
        await hashPassword(password),
        who.accountId,
        role,
        role === "member" && scope === "all" ? null : scope,
        role,
        who.accountId,
        PEOPLE_LIMIT[who.plan],
      ),
      ...clientLinkStmts(env, id, role, clientIds),
    ]);
  } catch (e) {
    // The same email added at the same moment: the unique index refused the batch.
    if (isUniqueViolation(e, "users.email")) throw new HttpError(409, "An account with that email already exists");
    throw e;
  }

  const [member] = await loadMembers(env, who.accountId, id);
  if (!member) throw peopleLimitError(who); // the last place was taken a moment ago

  // The new login hears who added them and where to sign in (never the password).
  await inBackground(ctx, () => notifyMemberAdded(env, id, who.accountId, role, req));
  return json({ member }, { status: 201 });
}

/**
 * PATCH /api/account/members/:id - { role?, viewer_scope?, client_ids? }.
 * member -> viewer: the role is switched FIRST (so no new timer can start), then
 * their open timer and Pomodoro are stopped, exactly as when a member is
 * removed. Their time entries stay theirs. Their API keys are kept; a viewer's
 * keys lose write/delete at request time (effectiveScopes).
 */
export async function updateMember(
  req: Request,
  memberId: string,
  who: Identity,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  requireCan(who, "account:manage");
  const body = await readJson<{ role?: unknown; viewer_scope?: unknown; client_ids?: unknown }>(
    req,
  );
  if (body.role === undefined && body.viewer_scope === undefined && body.client_ids === undefined) {
    throw new HttpError(400, "Nothing to update");
  }
  const [current] = await loadMembers(env, who.accountId, memberId);
  if (!current) throw new HttpError(404, "Member not found");

  const role = body.role === undefined ? current.role : parseRole(body.role);
  const becomesViewer = role === "viewer" && current.role === "member";
  // The scope survives a role change; a member turned viewer starts with nothing
  // unless told otherwise (a viewer is "selected" by default).
  const scope =
    body.viewer_scope !== undefined
      ? parseScope(body.viewer_scope)
      : becomesViewer
        ? "selected"
        : (current.viewer_scope ?? "selected");
  // The client list is replaced when given, or cleared when it no longer applies.
  let clientIds: string[] | null = null; // null = leave as is
  if (scope === "all") clientIds = [];
  else if (body.client_ids !== undefined) {
    clientIds = await parseClientIds(env, who.accountId, body.client_ids);
  } else if (becomesViewer) clientIds = [];

  // A viewer who starts working takes a place, like a new member.
  if (role === "member" && current.role === "viewer") await requirePersonSlot(env, who);

  const [updated] = await env.DB.batch([
    env.DB.prepare(
      // Decided on the row as it is now, not as it was read above.
      `UPDATE users SET role = ?, viewer_scope = ?
        WHERE id = ? AND account_id = ? AND (? = 'viewer' OR role = 'member' OR ${PEOPLE_COUNT} < ?)`,
    ).bind(
      role,
      role === "member" && scope === "all" ? null : scope,
      memberId,
      who.accountId,
      role,
      who.accountId,
      PEOPLE_LIMIT[who.plan],
    ),
    ...(clientIds === null
      ? []
      : [
          env.DB.prepare("DELETE FROM viewer_clients WHERE user_id IN (SELECT id FROM users WHERE id = ? AND role = ?)").bind(memberId, role),
          ...clientLinkStmts(env, memberId, role, clientIds),
        ]),
  ]);

  if (updated.meta.changes === 0) {
    if (role === "member") throw peopleLimitError(who);
    throw new HttpError(404, "Member not found"); // removed a moment ago
  }

  if (becomesViewer) {
    const now = nowIso();
    for (let i = 0; i < 5; i++) {
      if (!(await stopRunningForUser(env, memberId, now))) break;
    }
    await env.DB.prepare("DELETE FROM pomodoro_sessions WHERE user_id = ?").bind(memberId).run();
  }

  // A narrower list must not leave a timer ticking on a board they can no longer see.
  await stopTimersOutsideScope(env, who.accountId, memberId);
  // Their live socket was opened with the old access: it reconnects and is checked again.
  await closeActorSockets(env, who.accountId, memberId, true);

  if (role !== current.role) {
    await inBackground(ctx, () => notifyMemberRoleChanged(env, memberId, who.accountId, current.role, role, req));
  }
  const [member] = await loadMembers(env, who.accountId, memberId);
  return json({ member });
}

/**
 * DELETE /api/account/members/:id
 * The member's open timer and Pomodoro are stopped, their time entries and
 * finished Pomodoros move to the owner (so Timesheet keeps the hours), then
 * everything that belonged to the login is removed explicitly in one batch
 * (D1 does not reliably enforce ON DELETE CASCADE). Their session dies on the
 * next request because requireAuth no longer finds the user.
 */
export async function deleteMember(
  req: Request,
  memberId: string,
  who: Identity,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  requireCan(who, "account:manage");
  // Only members of THIS account; the owner's own id never matches.
  const member = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND account_id = ?")
    .bind(memberId, who.accountId)
    .first<{ id: string }>();
  if (!member) throw new HttpError(404, "Member not found");

  // Read before the login goes: the address to tell, and whose account it was.
  const info = await memberLoginInfo(env, memberId, who.accountId);
  await removeMemberLogin(env, memberId, who.accountId);
  if (info) await inBackground(ctx, () => notifyMemberLoginGone(env, info, "removed", req));
  return json({ ok: true });
}

/**
 * Removes a member or viewer login from the account `accountId`: open timers
 * are closed and their hours move to the owner, then every row of the login
 * is deleted in one batch and its id is recorded in deleted_accounts. Used by
 * the owner (DELETE /api/account/members/:id) and by the member themselves
 * (POST /api/account/delete).
 */
export async function removeMemberLogin(env: Env, memberId: string, accountId: string): Promise<void> {
  const now = nowIso();
  // Close their open timer(s) first so the hours are recorded, not dropped.
  for (let i = 0; i < 5; i++) {
    if (!(await stopRunningForUser(env, memberId, now))) break;
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM pomodoro_sessions WHERE user_id = ?").bind(memberId),
    // Race guard: the member may have started a timer after the loop above.
    // Close anything still open INSIDE the batch, before the reassignment, so
    // the owner can never inherit an open entry (a second running timer).
    // Ends at now, capped at start + the member's auto-stop limit if they set one, and
    // never more than 7 days after the start (as lib/autostop.ts cappedEnd).
    env.DB.prepare(
      `UPDATE time_entries
          SET ended_at = MIN(CASE
                WHEN COALESCE((SELECT auto_stop_hours FROM user_settings WHERE user_id = ?1), 0) > 0
                 AND strftime('%Y-%m-%dT%H:%M:%fZ', started_at,
                       '+' || (SELECT auto_stop_hours FROM user_settings WHERE user_id = ?1) || ' hours') < ?2
                THEN strftime('%Y-%m-%dT%H:%M:%fZ', started_at,
                       '+' || (SELECT auto_stop_hours FROM user_settings WHERE user_id = ?1) || ' hours')
                ELSE ?2 END,
              strftime('%Y-%m-%dT%H:%M:%fZ', started_at, '+168 hours'))
        WHERE user_id = ?1 AND ended_at IS NULL`,
    ).bind(memberId, now),
    env.DB.prepare(
      `UPDATE time_entries
          SET duration_seconds = MAX(0, CAST((julianday(ended_at) - julianday(started_at)) * 86400 + 0.5 AS INTEGER))
        WHERE user_id = ?1 AND ended_at IS NOT NULL AND duration_seconds IS NULL`,
    ).bind(memberId),
    env.DB.prepare("UPDATE time_entries SET user_id = ? WHERE user_id = ?").bind(accountId, memberId),
    env.DB.prepare("UPDATE pomodoro_done SET user_id = ? WHERE user_id = ?").bind(accountId, memberId),
    env.DB.prepare("UPDATE tasks SET assignee_id = NULL WHERE assignee_id = ?").bind(memberId),
    env.DB.prepare("UPDATE tasks SET updated_by = NULL WHERE updated_by = ?").bind(memberId),
    env.DB.prepare("DELETE FROM viewer_clients WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM api_keys WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM oauth_tokens WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM oauth_codes WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM mcp_audit_log WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM user_identities WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM email_tokens WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM email_prefs WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM login_devices WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM user_settings WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM terms_acceptances WHERE user_id = ?").bind(memberId),
    purgeOldDeletedIds(env, now),
    env.DB.prepare("INSERT OR IGNORE INTO deleted_accounts (id, deleted_at) VALUES (?, ?)").bind(memberId, now),
    env.DB.prepare("DELETE FROM users WHERE id = ? AND account_id = ?").bind(memberId, accountId),
  ]);
  // The login is gone: its open live sockets must not keep hearing the account's changes.
  await closeActorSockets(env, accountId, memberId, true);
}
