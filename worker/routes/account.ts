import { closeActorSockets } from "../lib/live.ts";
import type { Env } from "../env.ts";
import {
  createSessionToken,
  hashPassword,
  hasUsablePassword,
  SESSION_TTL_SECONDS,
  sessionCookie,
  verifyPassword,
  type Identity,
} from "../auth.ts";
import { HttpError, json, readBodyText, readJson, requireString, NEW_PASSWORD_RULES } from "../util.ts";
import { isAvatarKey, isAvatarTone } from "../../shared/avatars.ts";
import { inBackground, notifyPasswordChanged } from "../lib/notifications.ts";

/**
 * The statements that end every way in for a login: browser sessions, AI apps connected
 * over OAuth (and codes approved but not yet exchanged) and, when asked, API keys and
 * "Continue with Google" links (routes/google.ts; someone with the session could have
 * connected their own Google account). A Google link is removed only while the login
 * has a password afterwards, so a login can never be left with no way in.
 * Results: [users update, oauth_tokens, api_keys, oauth_codes, sessions, user_identities].
 * With a new password hash it is written by the same statement, so the cut happens with
 * it or not at all. Also used by a password reset (routes/email.ts).
 */
export function cutAccessStatements(
  env: Env,
  userId: string,
  now: string,
  revokeApiKeys: boolean,
  newPasswordHash?: string,
  removeGoogle = revokeApiKeys,
): D1PreparedStatement[] {
  return [
    newPasswordHash
      ? env.DB.prepare("UPDATE users SET sessions_valid_after = ?, password_hash = ? WHERE id = ?").bind(now, newPasswordHash, userId)
      : env.DB.prepare("UPDATE users SET sessions_valid_after = ? WHERE id = ?").bind(now, userId),
    env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, userId),
    revokeApiKeys
      ? env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, userId)
      : env.DB.prepare("SELECT 1 WHERE 0"),
    // An app approved but not yet exchanged would get fresh tokens after the cut.
    env.DB.prepare("DELETE FROM oauth_codes WHERE user_id = ?").bind(userId),
    // Every browser session.
    env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, userId),
    removeGoogle
      ? env.DB.prepare(
          `DELETE FROM user_identities
            WHERE user_id = ?1 AND (SELECT password_hash FROM users WHERE id = ?1) LIKE 'pbkdf2$%'`,
        ).bind(userId)
      : env.DB.prepare("SELECT 1 WHERE 0"),
  ];
}

/** Closes the live sockets of a login whose sessions were just cut. */
export async function closeLoginSockets(env: Env, userId: string): Promise<void> {
  const owner = await env.DB.prepare("SELECT COALESCE(account_id, id) AS account FROM users WHERE id = ?")
    .bind(userId)
    .first<{ account: string }>();
  if (owner) await closeActorSockets(env, owner.account, userId);
}

/**
 * Ends every other way in for this login: older sessions, AI apps connected over OAuth
 * (they ask to sign in again) and, unless the person keeps them, API keys. Someone who
 * learned the password could have created a key or connected an app; changing the
 * password must cut that too.
 */
async function invalidateOtherSessions(
  req: Request,
  env: Env,
  userId: string,
  /** The current session's "Keep me signed in" choice: this device's new session keeps it. */
  persistent: boolean,
  revokeApiKeys: boolean,
  /** A new password hash, written in the same batch: the cut happens with it or not at all. */
  newPasswordHash?: string,
): Promise<{ res: Response; googleRemoved: boolean; keysRevoked: number }> {
  const now = new Date().toISOString();
  // Every browser session, this one too: this device gets a new one below.
  const results = await env.DB.batch(cutAccessStatements(env, userId, now, revokeApiKeys, newPasswordHash));
  const [, oauth, keys] = results;
  const google = revokeApiKeys ? (results[5].meta.changes ?? 0) : 0;
  // Live sockets of the old sessions close; this device's tab reconnects with its new cookie.
  await closeLoginSockets(env, userId);
  // The current device gets a fresh session, dated after the cut (see resolveSession).
  const token = await createSessionToken(userId, env, {
    issuedAt: Math.floor(Date.parse(now) / 1000) + 1,
    userAgent: req.headers.get("user-agent"),
    // A new password was just typed (a real sign-in); sign out everywhere is not one.
    signedIn: newPasswordHash !== undefined,
    persistent,
  });
  const res = json(
    { ok: true, revoked: { oauth_tokens: oauth.meta.changes ?? 0, api_keys: revokeApiKeys ? (keys.meta.changes ?? 0) : 0, google } },
    { headers: { "Set-Cookie": sessionCookie(token, persistent) } },
  );
  return { res, googleRemoved: google > 0, keysRevoked: revokeApiKeys ? (keys.meta.changes ?? 0) : 0 };
}

/** A login that signs in with Google only has no password to check (routes/google.ts). */
export const NO_PASSWORD_YET =
  'This login has no password yet. Set one with "Forgot password?" on the sign-in page.';

/** `revoke_api_keys` defaults to true: only an explicit false keeps the keys. */
const revokeKeysOf = (body: { revoke_api_keys?: unknown }) => body.revoke_api_keys !== false;

/** POST /api/account/password - { current_password, new_password } */
export async function changePassword(
  req: Request,
  userId: string,
  env: Env,
  /** This device's "Keep me signed in" choice (Identity.sessionPersistent), kept for its new cookie. */
  persistent: boolean,
  ctx?: ExecutionContext,
): Promise<Response> {
  const body = await readJson<{ current_password?: unknown; new_password?: unknown; revoke_api_keys?: unknown }>(req);
  const current = requireString(body.current_password, "current_password", { max: 200 });
  const next = requireString(body.new_password, "new_password", NEW_PASSWORD_RULES);

  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
    .bind(userId)
    .first<{ password_hash: string }>();
  if (row && !hasUsablePassword(row.password_hash)) throw new HttpError(403, NO_PASSWORD_YET);
  if (!row || !(await verifyPassword(current, row.password_hash))) {
    throw new HttpError(403, "Current password is incorrect");
  }
  if (current === next) throw new HttpError(400, "New password must be different");

  const { res, googleRemoved, keysRevoked } = await invalidateOtherSessions(req, env, userId, persistent, revokeKeysOf(body), await hashPassword(next));
  await inBackground(ctx, () => notifyPasswordChanged(env, userId, "change", req, googleRemoved, keysRevoked));
  return res;
}

/** POST /api/account/sign-out-everywhere - { revoke_api_keys? }: ends sessions on all other devices. */
export async function signOutEverywhere(req: Request, userId: string, env: Env, persistent: boolean): Promise<Response> {
  const text = await readBodyText(req);
  let body: { revoke_api_keys?: unknown } = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new HttpError(400, "Invalid JSON body");
    }
  }
  return (await invalidateOtherSessions(req, env, userId, persistent, revokeKeysOf(body ?? {}))).res;
}

/** GET /api/account/sessions - this login's signed-in devices: browser sessions and native apps. */
export async function listSessions(who: Identity, env: Env): Promise<Response> {
  const since = new Date(Date.now() - SESSION_TTL_SECONDS * 1000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id, created_at, last_seen_at, user_agent FROM sessions
      WHERE user_id = ? AND revoked_at IS NULL AND created_at > ?
      ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 50`,
  )
    .bind(who.actorId, since)
    .all<{ id: string; created_at: string; last_seen_at: string | null; user_agent: string | null }>();
  // One live token per device; a refresh writes a new row, so its time counts as activity.
  const { results: apps } = await env.DB.prepare(
    `SELECT t.grant_id AS id, c.client_name AS app_name, t.device_name, COALESCE(t.granted_at, t.created_at) AS created_at,
            COALESCE(t.last_used_at, t.created_at) AS last_seen_at
       FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
      WHERE t.user_id = ? AND t.grant_id IS NOT NULL AND t.revoked_at IS NULL AND t.refresh_expires_at > ?
      ORDER BY last_seen_at DESC LIMIT 50`,
  )
    .bind(who.actorId, new Date().toISOString())
    .all<{ id: string; app_name: string; device_name: string | null; created_at: string; last_seen_at: string }>();
  return json({
    sessions: results.map((s) => ({ ...s, current: s.id === who.sessionId })),
    apps: apps.map((a) => ({ ...a, current: a.id === who.nativeGrantId })),
  });
}

/** DELETE /api/account/sessions/:id - signs that browser or native app out (only this login's own). */
export async function revokeSession(sessionId: string, who: Identity, env: Env): Promise<Response> {
  const now = new Date().toISOString();
  const [session, app] = await env.DB.batch([
    env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(now, sessionId, who.actorId),
    env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND user_id = ? AND revoked_at IS NULL").bind(now, sessionId, who.actorId),
  ]);
  if (!session.meta.changes && !app.meta.changes) throw new HttpError(404, "Session not found");
  // That device's live socket closes; this login's other tabs reconnect with valid cookies.
  await closeActorSockets(env, who.accountId, who.actorId);
  return json({ ok: true });
}

/**
 * PATCH /api/account/profile - { display_name?, avatar?, avatar_tone? }, each
 * a value or null to clear. The signed-in login's own profile, as the rest of
 * its account sees it. The avatar is a key from shared/avatars.ts.
 */
export async function updateProfile(req: Request, userId: string, env: Env): Promise<Response> {
  const body = await readJson<{ display_name?: unknown; avatar?: unknown; avatar_tone?: unknown }>(req);
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (body.display_name !== undefined) {
    let name: string | null = null;
    if (body.display_name !== null) {
      name = cleanDisplayName(requireString(body.display_name, "display_name", { max: 200 }));
    }
    sets.push("display_name = ?");
    binds.push(name);
  }
  if (body.avatar !== undefined) {
    if (body.avatar !== null && !isAvatarKey(body.avatar)) throw new HttpError(400, "Unknown avatar");
    sets.push("avatar = ?");
    binds.push(body.avatar);
  }
  if (body.avatar_tone !== undefined) {
    if (body.avatar_tone !== null && !isAvatarTone(body.avatar_tone)) throw new HttpError(400, "Unknown avatar colour");
    sets.push("avatar_tone = ?");
    binds.push(body.avatar_tone);
  }
  if (sets.length === 0) throw new HttpError(400, "Nothing to update");
  await env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...binds, userId)
    .run();
  return json({ ok: true });
}

/**
 * One visible line: NFC, no control or format characters (zero-width, bidi
 * overrides), no line separators, single spaces. A name cannot look like an
 * email (MCP finds people by email first, then by name) nor stack combining
 * marks. Returns null for a name that is empty once cleaned.
 */
export function cleanDisplayName(raw: string): string | null {
  const name = raw
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!name) return null;
  if (name.length > 40) throw new HttpError(400, "The name can be at most 40 characters");
  if (name.includes("@")) throw new HttpError(400, "A name cannot contain @");
  if (/\p{M}{3,}/u.test(name)) throw new HttpError(400, "That name has too many accents on one letter");
  if (!/[\p{L}\p{N}]/u.test(name)) throw new HttpError(400, "A name needs at least one letter or digit");
  return name;
}

