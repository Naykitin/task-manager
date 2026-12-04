import type { Env } from "../env.ts";
import { createSessionToken, hashPassword, sessionCookie, verifyPassword } from "../auth.ts";
import { HttpError, json, readJson, requireString } from "../util.ts";
import { isAvatarKey, isAvatarTone } from "../../shared/avatars.ts";

async function invalidateOtherSessions(env: Env, userId: string): Promise<Response> {
  await env.DB.prepare("UPDATE users SET sessions_valid_after = ? WHERE id = ?")
    .bind(new Date().toISOString(), userId)
    .run();
  // The current device gets a fresh session; every older one stops working.
  const token = await createSessionToken(userId, env);
  return json({ ok: true }, { headers: { "Set-Cookie": sessionCookie(token) } });
}

/** POST /api/account/password - { current_password, new_password } */
export async function changePassword(req: Request, userId: string, env: Env): Promise<Response> {
  const body = await readJson<{ current_password?: unknown; new_password?: unknown }>(req);
  const current = requireString(body.current_password, "current_password", { max: 200 });
  const next = requireString(body.new_password, "new_password", { min: 8, max: 200 });

  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
    .bind(userId)
    .first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(current, row.password_hash))) {
    throw new HttpError(403, "Current password is incorrect");
  }
  if (current === next) throw new HttpError(400, "New password must be different");

  await env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
    .bind(await hashPassword(next), userId)
    .run();
  return invalidateOtherSessions(env, userId);
}

/** POST /api/account/sign-out-everywhere - ends sessions on all other devices. */
export async function signOutEverywhere(userId: string, env: Env): Promise<Response> {
  return invalidateOtherSessions(env, userId);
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

