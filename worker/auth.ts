import { SignJWT, jwtVerify } from "jose";
import type { Env } from "./env.ts";
import { HttpError } from "./util.ts";
import { PLAN_SQL, parsePlan, type Plan } from "./plan.ts";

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

/** Constant-time comparison of two byte arrays. */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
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

const COOKIE_NAME = "tm_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

function secretKey(env: Env): Uint8Array {
  if (!env.JWT_SECRET) {
    throw new HttpError(500, "Server misconfigured: JWT_SECRET is not set");
  }
  return new TextEncoder().encode(env.JWT_SECRET);
}

export async function createSessionToken(
  userId: string,
  env: Env,
  /** Seconds; after a password change the new session is dated past the cut. */
  issuedAt?: number,
): Promise<string> {
  return new SignJWT({ sub: userId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(issuedAt)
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
  accountId: string;
  role: Role;
  clientScope: "all" | "selected" | null;
  seesMoney: boolean;
  seesActivity: boolean;
  plan: Plan;
}

/**
 * Columns every credential lookup selects from `users u` so one query yields
 * the whole Identity. members_see_money lives on the owner's settings row.
 */
export const IDENTITY_COLUMNS = `u.account_id, u.role, u.viewer_scope,
  COALESCE((SELECT s.members_see_money FROM user_settings s
             WHERE s.user_id = COALESCE(u.account_id, u.id)), 0) AS members_see_money,
  COALESCE((SELECT s.members_see_activity FROM user_settings s
             WHERE s.user_id = COALESCE(u.account_id, u.id)), 1) AS members_see_activity,
  ${PLAN_SQL} AS plan`;

export interface IdentityRow {
  account_id: string | null;
  role: string | null;
  viewer_scope: string | null;
  members_see_money: number;
  members_see_activity: number;
  plan: string | null;
}

/**
 * Builds the Identity for `actorId` from a row selected with IDENTITY_COLUMNS.
 * Fails closed: a login inside an account whose role is missing or unknown is
 * treated as a viewer with nothing selected.
 */
export function identityFromRow(actorId: string, row: IdentityRow): Identity {
  const plan = parsePlan(row.plan);
  if (!row.account_id) {
    return { actorId, accountId: actorId, role: "owner", clientScope: null, seesMoney: true, seesActivity: true, plan };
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
  };
}

export async function resolveSession(token: string, env: Env): Promise<Identity | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(env));
    if (typeof payload.sub !== "string") return null;
    // Reject sessions issued before "sign out everywhere" / a password change.
    const row = await env.DB.prepare(
      `SELECT u.sessions_valid_after, ${IDENTITY_COLUMNS} FROM users u WHERE u.id = ?`,
    )
      .bind(payload.sub)
      .first<{ sessions_valid_after: string | null } & IdentityRow>();
    if (!row) return null;
    if (
      row.sessions_valid_after &&
      // <=: a session issued in the same second as the cut (iat has whole seconds) is
      // cut too, e.g. a login that checked the old password while it was being changed.
      (payload.iat ?? 0) <= Math.floor(Date.parse(row.sessions_valid_after) / 1000)
    ) {
      return null;
    }
    return identityFromRow(payload.sub, row);
  } catch {
    return null;
  }
}

/** The signed-in person's id, or null (kept for callers that only need the actor). */
export async function verifySessionToken(token: string, env: Env): Promise<string | null> {
  return (await resolveSession(token, env))?.actorId ?? null;
}

export function sessionCookie(token: string): string {
  return [
    `${COOKIE_NAME}=${token}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ].join("; ");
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
