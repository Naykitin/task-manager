import type { Env } from "../env.ts";
import type { AccountMember } from "../../shared/types.ts";
import { hashPassword, requireOwner, type Identity } from "../auth.ts";
import { HttpError, json, newId, nowIso, readJson, requireString } from "../util.ts";
import { EMAIL_RE } from "./auth.ts";
import { stopRunningForUser } from "./timer.ts";

// Account members: extra logins that work inside the owner's account. Every
// endpoint here is owner-only (a member gets 403).

/** GET /api/account/members */
export async function listMembers(who: Identity, env: Env): Promise<Response> {
  requireOwner(who);
  const { results } = await env.DB.prepare(
    "SELECT id, email, created_at FROM users WHERE account_id = ? ORDER BY created_at ASC",
  )
    .bind(who.accountId)
    .all<AccountMember>();
  return json({ members: results });
}

/** POST /api/account/members - { email, password }; same rules as register. */
export async function createMember(req: Request, who: Identity, env: Env): Promise<Response> {
  requireOwner(who);
  const body = await readJson<{ email?: string; password?: string }>(req);
  const email = requireString(body.email, "email", { max: 254 }).toLowerCase();
  const password = requireString(body.password, "password", { min: 8, max: 200 });
  if (!EMAIL_RE.test(email)) throw new HttpError(400, "Please enter a valid email address");

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
    .bind(email)
    .first();
  if (existing) throw new HttpError(409, "An account with that email already exists");

  const id = newId();
  // account_id is always the OWNER's id: members never nest.
  await env.DB.prepare(
    "INSERT INTO users (id, email, password_hash, account_id) VALUES (?, ?, ?, ?)",
  )
    .bind(id, email, await hashPassword(password), who.accountId)
    .run();

  const member = await env.DB.prepare("SELECT id, email, created_at FROM users WHERE id = ?")
    .bind(id)
    .first<AccountMember>();
  return json({ member }, { status: 201 });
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
  memberId: string,
  who: Identity,
  env: Env,
): Promise<Response> {
  requireOwner(who);
  // Only members of THIS account; the owner's own id never matches.
  const member = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND account_id = ?")
    .bind(memberId, who.accountId)
    .first<{ id: string }>();
  if (!member) throw new HttpError(404, "Member not found");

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
    // Ends at now, capped at start + the member's auto-stop limit if they set one.
    env.DB.prepare(
      `UPDATE time_entries
          SET ended_at = CASE
                WHEN COALESCE((SELECT auto_stop_hours FROM user_settings WHERE user_id = ?1), 0) > 0
                 AND strftime('%Y-%m-%dT%H:%M:%fZ', started_at,
                       '+' || (SELECT auto_stop_hours FROM user_settings WHERE user_id = ?1) || ' hours') < ?2
                THEN strftime('%Y-%m-%dT%H:%M:%fZ', started_at,
                       '+' || (SELECT auto_stop_hours FROM user_settings WHERE user_id = ?1) || ' hours')
                ELSE ?2 END
        WHERE user_id = ?1 AND ended_at IS NULL`,
    ).bind(memberId, now),
    env.DB.prepare(
      `UPDATE time_entries
          SET duration_seconds = MAX(0, CAST((julianday(ended_at) - julianday(started_at)) * 86400 + 0.5 AS INTEGER))
        WHERE user_id = ?1 AND ended_at IS NOT NULL AND duration_seconds IS NULL`,
    ).bind(memberId),
    env.DB.prepare("UPDATE time_entries SET user_id = ? WHERE user_id = ?").bind(
      who.accountId,
      memberId,
    ),
    env.DB.prepare("UPDATE pomodoro_done SET user_id = ? WHERE user_id = ?").bind(
      who.accountId,
      memberId,
    ),
    env.DB.prepare("DELETE FROM api_keys WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM oauth_tokens WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM oauth_codes WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM mcp_audit_log WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM user_settings WHERE user_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM users WHERE id = ? AND account_id = ?").bind(
      memberId,
      who.accountId,
    ),
  ]);
  return json({ ok: true });
}
