import { SignJWT, jwtVerify } from "jose";
import type { Env } from "./env.ts";
import { HttpError, newId } from "./util.ts";
import { PLAN_SQL, parsePlan, type Plan } from "./plan.ts";
import { auditCutoff } from "./lib/retention.ts";

// ---------------------------------------------------------------------------
// Password hashing — PBKDF2 via the Web Crypto API (works natively in Workers,
// no bcrypt native dependency). Stored format:
//   pbkdf2$<iterations>$<saltBase64>$<hashBase64>
// ---------------------------------------------------------------------------

const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const KEY_BITS = 256;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function pbkdf2(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    KEY_BITS,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(hash)}`;
}

/**
 * A login that has no password (made by "Continue with Google", or whose password was
 * voided before linking one; routes/google.ts) stores this instead of a hash. It is not
 * in the pbkdf2 format, so verifyPassword() never accepts it; the person sets a password
 * through "Forgot password". The random part only keeps every row different.
 */
const NO_PASSWORD_PREFIX = "none$";

export function unusablePasswordHash(): string {
  return `${NO_PASSWORD_PREFIX}${crypto.randomUUID()}`;
}

/** False for a login without a password (see unusablePasswordHash). */
export function hasUsablePassword(stored: string | null | undefined): boolean {
  return typeof stored === "string" && stored.startsWith("pbkdf2$");
}

/** How long after signing in a session counts as "just signed in" (sessionIsRecent). */
export const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

/**
 * True when the browser session making the request signed in (password or Google) within
 * RECENT_SIGN_IN_MS: the re-authentication a login without a password can give (deleting
 * the account, connecting Google). API keys and OAuth have no session: never recent.
 */
export async function sessionIsRecent(
  env: Env,
  who: { actorId: string; sessionId?: string },
  maxMs = RECENT_SIGN_IN_MS,
): Promise<boolean> {
  if (!who.sessionId) return false;
  const row = await env.DB.prepare("SELECT signed_in_at FROM sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(who.sessionId, who.actorId)
    .first<{ signed_in_at: string | null }>();
  return !!row?.signed_in_at && Date.now() - Date.parse(row.signed_in_at) <= maxMs;
}

/** Constant-time comparison of two byte arrays. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations)) return false;
  const salt = fromBase64(parts[2]);
  const expected = fromBase64(parts[3]);
  const actual = await pbkdf2(password, salt, iterations);
  return timingSafeEqual(actual, expected);
}

// ---------------------------------------------------------------------------
// Session JWTs (HS256) stored in an HttpOnly cookie.
// ---------------------------------------------------------------------------

// "__Host-": the browser accepts this cookie only with Secure, Path=/ and no Domain, so
// no subdomain (once the app has its own domain) can set or overwrite the session.
// Renamed together with the sessions table (0026), which signs everyone out once anyway.
const COOKIE_NAME = "__Host-tm_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

function secretKey(env: Env): Uint8Array {
  if (!env.JWT_SECRET) {
    throw new HttpError(500, "Server misconfigured: JWT_SECRET is not set");
  }
  return new TextEncoder().encode(env.JWT_SECRET);
}

/**
 * Starts a session: a `sessions` row (so it can be listed and revoked) and a JWT that
 * names it (`sid`). Expired and revoked rows of this login are pruned at the same time.
 */
export async function createSessionToken(
  userId: string,
  env: Env,
  opts: {
    /** Seconds; after a password change the new session is dated past the cut. */
    issuedAt?: number;
    /** The browser's User-Agent, to tell devices apart in Settings. */
    userAgent?: string | null;
    /**
     * Sign-in by password: the hash that was just verified. The session row is written
     * only if the stored hash is still that one, so a login that checked the old password
     * while it was being changed cannot outlive the change (401 instead).
     */
    passwordHash?: string;
    /**
     * False for a session that replaces this device's after a cut (sign out everywhere):
     * the person did not sign in again, so it does not count as a recent sign-in
     * (sessionIsRecent). Default true.
     */
    signedIn?: boolean;
    /**
     * "Keep me signed in" was ticked: the cookie lasts SESSION_TTL_SECONDS instead of
     * ending with the browser (sessionCookie). Stored on the row so a cookie re-issued for
     * this device later (password change, sign out everywhere) keeps the choice.
     * Default false. The server-side lifetime is the same either way.
     */
    persistent?: boolean;
  } = {},
): Promise<string> {
  const sid = newId();
  const expired = new Date(Date.now() - SESSION_TTL_SECONDS * 1000).toISOString();
  const results = await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND (created_at < ? OR revoked_at IS NOT NULL)").bind(userId, expired),
    // Housekeeping on every sign-in (there is no cron): the AI activity log of logins that
    // stopped using MCP is pruned here too, so the 90 days hold for everyone
    // (idx_mcp_audit_created covers it).
    env.DB.prepare("DELETE FROM mcp_audit_log WHERE created_at < ?").bind(auditCutoff()),
    env.DB.prepare(
      `INSERT INTO sessions (id, user_id, user_agent, last_seen_at, signed_in_at, persistent)
       SELECT ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR (SELECT password_hash FROM users WHERE id = ?) = ?`,
    ).bind(
      sid,
      userId,
      opts.userAgent ? opts.userAgent.slice(0, 200) : null,
      new Date().toISOString(),
      opts.signedIn === false ? null : new Date().toISOString(),
      opts.persistent === true ? 1 : 0,
      opts.passwordHash ?? null,
      userId,
      opts.passwordHash ?? null,
    ),
  ]);
  if (!results[results.length - 1].meta.changes) throw new HttpError(401, "Invalid email or password");
  return new SignJWT({ sub: userId, sid })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(SESSION_AUD)
    .setIssuedAt(opts.issuedAt)
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(secretKey(env));
}

export type Role = "owner" | "member" | "viewer";

/**
 * Who is making a request.
 *  - actorId:   the person who signed in (credentials, timers, Pomodoro, sessions)
 *  - accountId: whose data is being worked on (= the owner's id; for an owner
 *               it equals actorId)
 *  - role:      what they may do (see permissions.ts: can / visibleBoards)
 *  - clientScope: viewers and members. 'all' sees every board; 'selected' sees
 *               only the boards of clients listed in viewer_clients (a column
 *               name from the viewer days). Owners: null, they see everything
 *  - seesMoney: rates and amounts may be shown (owner, or members_see_money)
 *  - seesActivity: colleagues' current work and per-person hours may be shown
 *               (owner, or a member while members_see_activity is on; never a viewer)
 *  - plan:      the ACCOUNT's plan (plan.ts: hasFeature / requirePlan)
 * Everything is read from the database on every request (never from the JWT),
 * so removing a member or changing a role takes effect immediately.
 */
export interface Identity {
  actorId: string;
  /** The browser session making the request (sessions.id); absent for API keys and OAuth. */
  sessionId?: string;
  /** That session's "Keep me signed in" choice (sessions.persistent); absent without a session. */
  sessionPersistent?: boolean;
  /** Set when a native app is calling: its device's grant (oauth_tokens.grant_id; nativeAuth.ts). */
  nativeGrantId?: string;
  accountId: string;
  role: Role;
  clientScope: "all" | "selected" | null;
  seesMoney: boolean;
  seesActivity: boolean;
  plan: Plan;
  /** The login's own "stop a forgotten timer after N hours" setting (0 = off; lib/autostop.ts). */
  autoStopHours: number;
  /** Terms versions this login has accepted (lib/terms.ts termsPendingFor). */
  termsAccepted: readonly string[];
  /** The ACCOUNT OWNER's address confirmation and sign-up time (verification.ts). */
  ownerEmail: { verified: boolean; createdAt: string | null };
}

/**
 * Columns every credential lookup selects from `users u` so one query yields
 * the whole Identity. members_see_money lives on the owner's settings row;
 * auto_stop_hours and the accepted Terms versions belong to the login (u.id), read
 * here so a request needs no separate query for the Terms gate or auto-stop. The
 * account owner's email confirmation and sign-up time feed the gate in verification.ts.
 */
export const IDENTITY_COLUMNS = `u.account_id, u.role, u.viewer_scope,
  COALESCE((SELECT s.members_see_money FROM user_settings s
             WHERE s.user_id = COALESCE(u.account_id, u.id)), 0) AS members_see_money,
  COALESCE((SELECT s.members_see_activity FROM user_settings s
             WHERE s.user_id = COALESCE(u.account_id, u.id)), 1) AS members_see_activity,
  ${PLAN_SQL} AS plan,
  COALESCE((SELECT s.auto_stop_hours FROM user_settings s WHERE s.user_id = u.id), 0) AS auto_stop_hours,
  (SELECT json_group_array(ta.version) FROM terms_acceptances ta WHERE ta.user_id = u.id) AS terms_accepted,
  (SELECT ov.email_verified_at FROM users ov WHERE ov.id = COALESCE(u.account_id, u.id)) AS owner_verified_at,
  (SELECT ov.created_at FROM users ov WHERE ov.id = COALESCE(u.account_id, u.id)) AS owner_created_at`;

export interface IdentityRow {
  account_id: string | null;
  role: string | null;
  viewer_scope: string | null;
  members_see_money: number;
  members_see_activity: number;
  plan: string | null;
  auto_stop_hours: number | null;
  terms_accepted: string | null;
  owner_verified_at: string | null;
  owner_created_at: string | null;
}

/** The JSON array from IDENTITY_COLUMNS; anything unreadable counts as nothing accepted (fails closed). */
function parseAccepted(raw: string | null): string[] {
  try {
    const v: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Builds the Identity for `actorId` from a row selected with IDENTITY_COLUMNS.
 * Fails closed: a login inside an account whose role is missing or unknown is
 * treated as a viewer with nothing selected.
 */
export function identityFromRow(actorId: string, row: IdentityRow): Identity {
  const plan = parsePlan(row.plan);
  const own = {
    autoStopHours: Number(row.auto_stop_hours) || 0,
    termsAccepted: parseAccepted(row.terms_accepted),
    ownerEmail: { verified: Boolean(row.owner_verified_at), createdAt: row.owner_created_at ?? null },
  };
  if (!row.account_id) {
    return { actorId, accountId: actorId, role: "owner", clientScope: null, seesMoney: true, seesActivity: true, plan, ...own };
  }
  const flag = row.members_see_money === 1;
  if (row.role === "member") {
    // A member sees everything unless the owner narrowed them; NULL means "all".
    const clientScope = row.viewer_scope === "selected" ? "selected" : "all";
    return {
      actorId,
      accountId: row.account_id,
      role: "member",
      clientScope,
      seesMoney: flag,
      seesActivity: row.members_see_activity === 1,
      plan,
      ...own,
    };
  }
  return {
    actorId,
    accountId: row.account_id,
    role: "viewer",
    clientScope: row.role === "viewer" && row.viewer_scope === "all" ? "all" : "selected",
    seesMoney: flag,
    seesActivity: false, // viewers never see who tracked what
    plan,
    ...own,
  };
}

/**
 * Session tokens name their purpose and algorithm, so a token signed with the same
 * JWT_SECRET for something else (the OAuth consent request) can never pass as a session.
 */
const SESSION_AUD = "tm-session";
const SESSION_VERIFY = { audience: SESSION_AUD, algorithms: ["HS256"] };

export async function resolveSession(token: string, env: Env): Promise<Identity | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(env), SESSION_VERIFY);
    if (typeof payload.sub !== "string") return null;
    // Every session is a row now: a token without one (issued before sessions existed)
    // or whose row was revoked (sign out, sign out everywhere, password change) is refused.
    if (typeof payload.sid !== "string") return null;
    const row = await env.DB.prepare(
      `SELECT u.sessions_valid_after, s.revoked_at AS session_revoked_at, s.last_seen_at AS session_seen_at,
              s.persistent AS session_persistent,
              ${IDENTITY_COLUMNS}
         FROM users u JOIN sessions s ON s.id = ? AND s.user_id = u.id
        WHERE u.id = ?`,
    )
      .bind(payload.sid, payload.sub)
      .first<
        {
          sessions_valid_after: string | null;
          session_revoked_at: string | null;
          session_seen_at: string | null;
          session_persistent: number | null;
        } & IdentityRow
      >();
    if (!row || row.session_revoked_at) return null;
    if (
      row.sessions_valid_after &&
      // <=: a session issued in the same second as the cut (iat has whole seconds) is
      // cut too, e.g. a login that checked the old password while it was being changed.
      (payload.iat ?? 0) <= Math.floor(Date.parse(row.sessions_valid_after) / 1000)
    ) {
      return null;
    }
    // "Last active" for the device list, at most once an hour per session.
    if (!row.session_seen_at || Date.now() - Date.parse(row.session_seen_at) > 3_600_000) {
      // Best effort: a failed write must never decide whether the person is signed in.
      await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), payload.sid)
        .run()
        .catch(() => undefined);
    }
    return { ...identityFromRow(payload.sub, row), sessionId: payload.sid, sessionPersistent: row.session_persistent === 1 };
  } catch {
    return null;
  }
}

/** The signed-in person's id, or null (kept for callers that only need the actor). */
export async function verifySessionToken(token: string, env: Env): Promise<string | null> {
  return (await resolveSession(token, env))?.actorId ?? null;
}

/**
 * The session cookie. Without "Keep me signed in" (`persistent` false) it has no Max-Age
 * or Expires: a browser-session cookie, gone when the browser closes (AEPD cookie guide,
 * WP194 3.2: a login cookie should last the session unless the person chooses longer).
 * With it, 30 days as the session itself. Every caller states the choice; a cookie
 * re-issued for an existing session passes that session's (Identity.sessionPersistent).
 */
export function sessionCookie(token: string, persistent: boolean): string {
  return [
    `${COOKIE_NAME}=${token}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Path=/",
    ...(persistent === true ? [`Max-Age=${SESSION_TTL_SECONDS}`] : []),
  ].join("; ");
}

/** A request body's `remember`: only a real `true` keeps the person signed in. */
export function wantsRemember(value: unknown): boolean {
  return value === true;
}

/** Revokes the session a token names (sign out); a bad or expired token is ignored. */
/** Returns the login whose session was revoked, or null. */
export async function revokeSessionToken(token: string, env: Env): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(env), SESSION_VERIFY);
    if (typeof payload.sid !== "string" || typeof payload.sub !== "string") return null;
    const res = await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(new Date().toISOString(), payload.sid, payload.sub)
      .run();
    return res.meta.changes ? payload.sub : null;
  } catch {
    return null; // nothing to revoke
  }
}

export function clearSessionCookie(): string {
  return [
    `${COOKIE_NAME}=`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ].join("; ");
}

export function readSessionCookie(req: Request): string | null {
  const header = req.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE_NAME) return rest.join("=");
  }
  return null;
}

/** Returns who is calling ({ actorId, accountId }) or throws HttpError(401). */
export async function requireAuth(req: Request, env: Env): Promise<Identity> {
  const token = readSessionCookie(req);
  if (!token) throw new HttpError(401, "Not authenticated");
  const who = await resolveSession(token, env);
  if (!who) throw new HttpError(401, "Not authenticated");
  return who;
}
