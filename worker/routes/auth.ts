import type { Env } from "../env.ts";
import type { User } from "../../shared/types.ts";
import {
  IDENTITY_COLUMNS,
  clearSessionCookie,
  createSessionToken,
  hashPassword,
  identityFromRow,
  sessionCookie,
  verifyPassword,
  type IdentityRow,
} from "../auth.ts";
import { HttpError, json, newId, readJson, requireString } from "../util.ts";
import { currentTermsVersion, pendingTerms, recordAcceptance, requireTermsConsent } from "../lib/terms.ts";
import { requireTurnstile, turnstileSiteKey } from "../lib/turnstile.ts";

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Fixed dummy hash used to run a real PBKDF2 derivation for unknown emails
// too, so login response time doesn't leak whether an account exists.
export const DUMMY_PASSWORD_HASH =
  "pbkdf2$100000$AQIDBAUGBwgJCgsMDQ4PEA==$AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";

/** Seed a fresh account with one default board + To Do / In Progress / Done. */
async function createDefaultBoard(env: Env, userId: string): Promise<void> {
  const boardId = newId();
  const stmts = [
    env.DB.prepare(
      "INSERT INTO boards (id, user_id, name) VALUES (?, ?, ?)",
    ).bind(boardId, userId, "My Board"),
  ];
  const cols = ["To Do", "In Progress", "Done"];
  cols.forEach((name, i) => {
    stmts.push(
      env.DB.prepare(
        "INSERT INTO columns (id, board_id, name, position) VALUES (?, ?, ?, ?)",
      ).bind(newId(), boardId, name, i),
    );
  });
  await env.DB.batch(stmts);
}

interface UserRow extends IdentityRow {
  id: string;
  email: string;
  created_at: string;
  owner_email: string | null;
}

/** The user as the client sees it: role, whether money is visible, viewer scope. */
async function toUser(env: Env, row: UserRow): Promise<User> {
  const who = identityFromRow(row.id, row);
  const user: User = {
    id: row.id,
    email: row.email,
    created_at: row.created_at,
    role: who.role,
    account_email: row.account_id ? row.owner_email : null,
    can_see_money: who.seesMoney,
  };
  const pending = await pendingTerms(env, row.id);
  if (pending) user.terms_pending = pending;
  if (who.role === "viewer") {
    user.viewer_scope = who.viewerScope ?? "selected";
    if (user.viewer_scope === "selected") {
      const { results } = await env.DB.prepare(
        "SELECT client_id FROM viewer_clients WHERE user_id = ?",
      )
        .bind(row.id)
        .all<{ client_id: string }>();
      user.client_ids = results.map((r) => r.client_id);
    }
  }
  return user;
}

const USER_SELECT = `SELECT u.id, u.email, u.created_at, o.email AS owner_email, ${IDENTITY_COLUMNS}
       FROM users u LEFT JOIN users o ON o.id = u.account_id`;

/** The user plus their role, read from the database (never from the JWT). */
async function loadUser(env: Env, id: string): Promise<User> {
  const row = await env.DB.prepare(`${USER_SELECT} WHERE u.id = ?`).bind(id).first<UserRow>();
  if (!row) throw new HttpError(401, "Not authenticated");
  return toUser(env, row);
}

export async function register(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{
    email?: string;
    password?: string;
    /** The version of the Terms the person saw and ticked (see lib/terms.ts). */
    terms_version?: string;
    turnstile_token?: string;
  }>(req);

  const email = requireString(body.email, "email", { max: 254 }).toLowerCase();
  const password = requireString(body.password, "password", { min: 8, max: 200 });

  if (!EMAIL_RE.test(email)) {
    throw new HttpError(400, "Please enter a valid email address");
  }
  const termsVersion = requireTermsConsent(env, body.terms_version);
  // Before the email lookup: bots learn nothing about which emails exist.
  await requireTurnstile(env, req, body.turnstile_token, "register");

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
    .bind(email)
    .first();
  if (existing) {
    throw new HttpError(409, "An account with that email already exists");
  }

  const id = newId();
  const passwordHash = await hashPassword(password);
  // The user and the proof of consent are written together.
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)").bind(id, email, passwordHash),
    ...(termsVersion ? [recordAcceptance(env, id, termsVersion)] : []),
  ]);

  await createDefaultBoard(env, id);

  const user: User = { ...(await loadUser(env, id)) };

  const token = await createSessionToken(id, env);
  return json(
    { user },
    { status: 201, headers: { "Set-Cookie": sessionCookie(token) } },
  );
}

export async function login(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ email?: string; password?: string; turnstile_token?: string }>(req);
  const email = requireString(body.email, "email", { max: 254 }).toLowerCase();
  const password = requireString(body.password, "password", { max: 200 });
  // Before the password hash: no PBKDF2 work for bots.
  await requireTurnstile(env, req, body.turnstile_token, "login");

  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.password_hash, u.created_at, o.email AS owner_email, ${IDENTITY_COLUMNS}
       FROM users u LEFT JOIN users o ON o.id = u.account_id
      WHERE u.email = ?`,
  )
    .bind(email)
    .first<UserRow & { password_hash: string }>();

  // Always run a verify — including for unknown emails, against a dummy
  // hash — so response time doesn't reveal whether the account exists.
  const ok = await verifyPassword(
    password,
    row ? row.password_hash : DUMMY_PASSWORD_HASH,
  );
  if (!row || !ok) {
    throw new HttpError(401, "Invalid email or password");
  }

  const token = await createSessionToken(row.id, env);
  const user = await toUser(env, row);
  return json(
    { user },
    { headers: { "Set-Cookie": sessionCookie(token) } },
  );
}

export function logout(): Response {
  return json(
    { ok: true },
    { headers: { "Set-Cookie": clearSessionCookie() } },
  );
}

export async function me(userId: string, env: Env): Promise<Response> {
  return json({ user: await loadUser(env, userId) });
}

/**
 * Public settings the sign-in and sign-up forms need: the Terms version to
 * accept and the Turnstile site key (each null when that feature is off).
 */
export function authConfig(env: Env): Response {
  return json({ terms_version: currentTermsVersion(env), turnstile_site_key: turnstileSiteKey(env) });
}

/** The signed-in login accepts the current Terms (any role, including viewers). */
export async function acceptTerms(req: Request, userId: string, env: Env): Promise<Response> {
  const body = await readJson<{ version?: string }>(req);
  const version = requireTermsConsent(env, body.version);
  if (!version) throw new HttpError(409, "There are no terms to accept");
  await recordAcceptance(env, userId, version).run();
  return json({ user: await loadUser(env, userId) });
}
