import { paddleConfig } from "../lib/paddle.ts";
import type { Env } from "../env.ts";
import type { User } from "../../shared/types.ts";
import { clientLinksEnabled, emailFlowsEnabled, googleEnabled, teamActivityEnabled } from "../lib/flags.ts";
import { linkOrigin, sendVerificationQuietly } from "./email.ts";
import { isHeaderSafeAddress } from "../lib/email.ts";
import {
  IDENTITY_COLUMNS,
  clearSessionCookie,
  createSessionToken,
  hashPassword,
  hasUsablePassword,
  identityFromRow,
  readSessionCookie,
  revokeSessionToken,
  sessionCookie,
  verifyPassword,
  wantsRemember,
  type IdentityRow,
} from "../auth.ts";
import { HttpError, isUniqueViolation, json, newId, readJson, requireString, NEW_PASSWORD_RULES } from "../util.ts";
import { currentTermsVersion, recordAcceptance, requireTermsConsent, termsPendingFor } from "../lib/terms.ts";
import { requireTurnstile, turnstileSiteKey } from "../lib/turnstile.ts";
import { allowLoginAttempt } from "../ratelimit.ts";
import { hosts } from "../hosts.ts";
import { closeActorSockets } from "../lib/live.ts";
import { inBackground, recordSignIn } from "../lib/notifications.ts";
import { ownerUnverified, readOnlyUnverified, verifyDeadline } from "../verification.ts";

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Fixed dummy hash used to run a real PBKDF2 derivation for unknown emails
// too, so login response time doesn't leak whether an account exists.
export const DUMMY_PASSWORD_HASH =
  "pbkdf2$100000$AQIDBAUGBwgJCgsMDQ4PEA==$AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";

/** The first task of a new account: a checklist that walks through the app. */
export const GETTING_STARTED = {
  title: "Getting started",
  description:
    "A quick tour. Tick the steps as you go, then delete this task (or keep it as an example).",
  steps: [
    "Create a task with + Add task in any column",
    "Start the timer on a task (the play button on its card)",
    "Drag a task to In Progress",
    "Connect your AI assistant: Settings → Integrations → Copy setup prompt",
    "Add a client with an hourly rate: Settings → Clients",
    "See your hours in Timesheet",
  ],
};

/**
 * Statements that seed a fresh account with one default board (To Do / In Progress / Done)
 * and the Getting started task in To Do.
 */
export function defaultBoardStatements(env: Env, userId: string): D1PreparedStatement[] {
  const boardId = newId();
  const stmts = [
    env.DB.prepare(
      "INSERT INTO boards (id, user_id, name) VALUES (?, ?, ?)",
    ).bind(boardId, userId, "My Board"),
  ];
  const cols = ["To Do", "In Progress", "Done"];
  const colIds = cols.map(() => newId());
  cols.forEach((name, i) => {
    stmts.push(
      env.DB.prepare(
        "INSERT INTO columns (id, board_id, name, position) VALUES (?, ?, ?, ?)",
      ).bind(colIds[i], boardId, name, i),
    );
  });
  const taskId = newId();
  stmts.push(
    env.DB.prepare("INSERT INTO tasks (id, column_id, title, description, position) VALUES (?, ?, ?, ?, 0)").bind(
      taskId,
      colIds[0],
      GETTING_STARTED.title,
      GETTING_STARTED.description,
    ),
  );
  GETTING_STARTED.steps.forEach((text, i) => {
    stmts.push(
      env.DB.prepare("INSERT INTO task_checklist_items (id, task_id, text, position) VALUES (?, ?, ?, ?)").bind(
        newId(),
        taskId,
        text,
        i,
      ),
    );
  });
  return stmts;
}

interface UserRow extends IdentityRow {
  id: string;
  email: string;
  display_name: string | null;
  avatar: string | null;
  avatar_tone: string | null;
  created_at: string;
  owner_email: string | null;
  onboarded_at: string | null;
  email_verified_at: string | null;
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
    plan: who.plan,
    display_name: row.display_name ?? null,
    avatar: row.avatar ?? null,
    avatar_tone: row.avatar_tone ?? null,
    team_size:
      1 +
      ((await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE account_id = ?").bind(who.accountId).first<{ n: number }>())
        ?.n ?? 0),
  };
  if (!row.onboarded_at) user.onboarding_pending = true;
  if (paddleConfig(env)) user.billing = true;
  if (clientLinksEnabled(env)) user.client_links = true;
  if (teamActivityEnabled(env)) user.team_activity = true;
  if (emailFlowsEnabled(env)) {
    user.email_verified = Boolean(row.email_verified_at);
    // The account owner's confirmation deadline (verification.ts), while it applies.
    if (ownerUnverified(env, who)) user.verify_deadline = verifyDeadline(who);
    user.read_only_unverified = readOnlyUnverified(env, who);
  }
  const pending = termsPendingFor(env, who);
  if (pending) user.terms_pending = pending;
  if (who.role !== "owner") {
    user.viewer_scope = who.clientScope ?? "selected";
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

const USER_SELECT = `SELECT u.id, u.email, u.created_at, u.onboarded_at, u.email_verified_at, u.display_name, u.avatar, u.avatar_tone, o.email AS owner_email, ${IDENTITY_COLUMNS}
       FROM users u LEFT JOIN users o ON o.id = u.account_id`;

/** The user plus their role, read from the database (never from the JWT). */
async function loadUser(env: Env, id: string): Promise<User> {
  const row = await env.DB.prepare(`${USER_SELECT} WHERE u.id = ?`).bind(id).first<UserRow>();
  if (!row) throw new HttpError(401, "Not authenticated");
  return toUser(env, row);
}

export async function register(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const body = await readJson<{
    email?: string;
    password?: string;
    /** The version of the Terms the person saw and ticked (see lib/terms.ts). */
    terms_version?: string;
    turnstile_token?: string;
    /** Opted in to the getting-started emails (lib/onboarding.ts); off unless true. */
    tips?: boolean;
    /** "Keep me signed in": a 30-day cookie instead of a browser-session one; off unless true. */
    remember?: unknown;
  }>(req);

  const email = requireString(body.email, "email", { max: 254 }).toLowerCase();
  const password = requireString(body.password, "password", NEW_PASSWORD_RULES);
  const tips = body.tips === true;
  const remember = wantsRemember(body.remember);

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
  // One batch: the user, the proof of consent and the starter board all exist,
  // or none does (a retry then works instead of answering "email taken").
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)").bind(id, email, passwordHash),
      ...(termsVersion ? [recordAcceptance(env, id, termsVersion)] : []),
      // The opt-in is stored either way, so "off" is an explicit choice too. Budget alerts
      // are written explicitly as well (on by default; lib/budgetAlerts.ts).
      env.DB.prepare(
        "INSERT INTO email_prefs (user_id, onboarding_tips, budget_alerts, updated_at) VALUES (?, ?, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
      ).bind(id, tips ? 1 : 0),
      ...defaultBoardStatements(env, id),
    ]);
  } catch (e) {
    // The same email registered at the same moment (double submit): the unique index
    // refused the whole batch, nothing was written.
    if (isUniqueViolation(e, "users.email")) throw new HttpError(409, "An account with that email already exists");
    throw e;
  }

  // A link to confirm the address, sent after the answer (the provider's response time is
  // not the sign-up's); it never fails the sign-up.
  const origin = emailFlowsEnabled(env) ? linkOrigin(env, req) : null;
  if (origin) {
    const sending = sendVerificationQuietly(env, id, origin);
    if (ctx) ctx.waitUntil(sending);
    else await sending;
  }

  const user: User = { ...(await loadUser(env, id)) };

  const token = await createSessionToken(id, env, { userAgent: req.headers.get("user-agent"), persistent: remember });
  // The sign-up device is this login's first: later sign-ins elsewhere are "new devices".
  await inBackground(undefined, () => recordSignIn(env, id, req.headers.get("user-agent"), req));
  return json(
    { user },
    { status: 201, headers: { "Set-Cookie": sessionCookie(token, remember) } },
  );
}

export async function login(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const body = await readJson<{ email?: string; password?: string; turnstile_token?: string; remember?: unknown }>(req);
  const remember = wantsRemember(body.remember);
  const email = requireString(body.email, "email", { max: 254 }).toLowerCase();
  const password = requireString(body.password, "password", { max: 200 });
  // Before the password hash: no PBKDF2 work for bots.
  await requireTurnstile(env, req, body.turnstile_token, "login");
  if (!(await allowLoginAttempt(env, email))) {
    throw new HttpError(429, "Too many sign-in attempts for this email. Wait a minute and try again.");
  }

  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.password_hash, u.created_at, u.onboarded_at, u.email_verified_at, u.display_name, u.avatar, u.avatar_tone, o.email AS owner_email, ${IDENTITY_COLUMNS}
       FROM users u LEFT JOIN users o ON o.id = u.account_id
      WHERE u.email = ?`,
  )
    .bind(email)
    .first<UserRow & { password_hash: string }>();

  // Always run a verify — including for unknown emails and logins without a password
  // (Google sign-in only), against a dummy hash — so response time doesn't reveal
  // whether the account exists or how it signs in.
  const usable = row !== null && hasUsablePassword(row.password_hash);
  const ok = await verifyPassword(
    password,
    usable ? row.password_hash : DUMMY_PASSWORD_HASH,
  );
  if (!row || !usable || !ok) {
    throw new HttpError(401, "Invalid email or password");
  }

  const token = await createSessionToken(row.id, env, {
    userAgent: req.headers.get("user-agent"),
    passwordHash: row.password_hash,
    persistent: remember,
  });
  // A device this login has not used before: a security alert (EMAIL_FLOWS, after the answer).
  await inBackground(ctx, () => recordSignIn(env, row.id, req.headers.get("user-agent"), req));
  const user = await toUser(env, row);
  return json(
    { user },
    { headers: { "Set-Cookie": sessionCookie(token, remember) } },
  );
}

/** POST /api/auth/logout - ends this session for real (its row is revoked), not only the cookie. */
export async function logout(req: Request, env: Env): Promise<Response> {
  const token = readSessionCookie(req);
  const userId = token ? await revokeSessionToken(token, env) : null;
  if (userId) {
    // Its live socket stops hearing changes too (the login's other tabs reconnect).
    const row = await env.DB.prepare("SELECT COALESCE(account_id, id) AS account FROM users WHERE id = ?").bind(userId).first<{ account: string }>();
    if (row) await closeActorSockets(env, row.account, userId);
  }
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
 * accept and the Turnstile site key (each null when that feature is off), and
 * whether "Forgot password?" is available (EMAIL_FLOWS).
 */
export function authConfig(env: Env): Response {
  return json({
    terms_version: currentTermsVersion(env),
    turnstile_site_key: turnstileSiteKey(env),
    email_flows: emailFlowsEnabled(env),
    // "Continue with Google" (routes/google.ts): both GOOGLE_* values are set.
    google_enabled: googleEnabled(env),
    // The public site (landing, legal texts), or null where it is not served yet.
    site_url: hosts(env).site ? `https://${hosts(env).site}` : null,
    // Where people write for help (the address replies to service emails go to).
    support_email: hosts(env).site && isHeaderSafeAddress(env.EMAIL_REPLY_TO) ? env.EMAIL_REPLY_TO : null,
  });
}

/** The signed-in login accepts the current Terms (any role, including viewers). */
export async function acceptTerms(req: Request, userId: string, env: Env): Promise<Response> {
  const body = await readJson<{ version?: string }>(req);
  const version = requireTermsConsent(env, body.version);
  if (!version) throw new HttpError(409, "There are no terms to accept");
  await recordAcceptance(env, userId, version).run();
  return json({ user: await loadUser(env, userId) });
}

/** The signed-in login finished or skipped the welcome steps (any role). */
export async function finishOnboarding(userId: string, env: Env): Promise<Response> {
  await env.DB.prepare("UPDATE users SET onboarded_at = ? WHERE id = ? AND onboarded_at IS NULL")
    .bind(new Date().toISOString(), userId)
    .run();
  return json({ user: await loadUser(env, userId) });
}
