// Password reset and email verification (EMAIL_FLOWS, lib/flags.ts; off in production).
//
//   POST /api/auth/password-reset/request  { email, turnstile_token? }  always 200
//   POST /api/auth/password-reset/confirm  { token, password, revoke_api_keys? }
//   POST /api/auth/verify-email            { token }
//   POST /api/account/verify-email/resend  (signed in)
//
// A link carries a random token in its fragment (/reset#token, /verify#token), so it
// stays out of server logs and Referer headers. Only SHA-256 of the token is stored
// (email_tokens.token_hash); a token is consumed by one DELETE ... RETURNING, so it
// works once even when two requests race. A new link does not end older ones (they
// expire on their own); a successful reset or verify ends every link of its kind.
// At most one email a minute and DAILY_CAP a day per login and kind, and at most
// EMAIL_DAILY_LIMIT of each kind per UTC day for everyone (lib/email.ts; past it a
// reset request still answers the same 200, a resend answers 503 as when the provider
// fails). A link whose email did not go out stops working at once (voidToken): deleted
// when the cap refused it, expired but still counted toward the cooldown and DAILY_CAP
// when the provider failed. Every login
// (owner, member, viewer) has an email and a password, so each can reset its own.
//
// No account enumeration: a reset request answers the same 200 for any address, and
// the lookup, the token and the email happen after the answer (ctx.waitUntil), so the
// response time does not depend on whether the address has an account either.
import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import { hashPassword } from "../auth.ts";
import {
  sendEmail,
  sendEmailQuietly,
  sendFailure,
  type EmailKind,
  type EmailMessage,
  type SendOutcome,
} from "../lib/email.ts";
import { requireTurnstile } from "../lib/turnstile.ts";
import { allowEmailAttempt } from "../ratelimit.ts";
import { HttpError, json, NEW_PASSWORD_RULES, readJson, requireString } from "../util.ts";
import { closeLoginSockets, cutAccessStatements } from "./account.ts";
import { appOrigin, inBackground, notifyPasswordChanged } from "../lib/notifications.ts";
import { EMAIL_RE } from "./auth.ts";
import { sendWelcomeIfDue } from "../lib/onboarding.ts";
import { verifyDeadline } from "../verification.ts";

/** A link's purpose; also the kind of email (and daily budget) that carries it. */
export type EmailPurpose = Extract<EmailKind, "reset" | "verify">;

/** How long a link works. */
export const TOKEN_TTL_MS: Record<EmailPurpose, number> = {
  reset: 30 * 60 * 1000,
  verify: 24 * 60 * 60 * 1000,
};

/** At most one email of each kind per login in this time (mailbombing a known address). */
export const RESEND_COOLDOWN_MS = 60 * 1000;

/** At most this many emails of each kind per login in DAILY_WINDOW_MS; more are silently not sent. */
export const DAILY_CAP = 5;
export const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

const INVALID_LINK = "This link is invalid or has expired. Ask for a new one.";

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashToken(token: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

/** 256 random bits, base64url. */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Where links point: the app's own host when it is set (hosts.ts). Without APP_HOST the
 * request's origin is used only while nothing really leaves the Worker (no provider, or
 * the tests' capture): a real email must not carry a link built from a Host header.
 * Null: do not send (a warning without the address or token is logged).
 */
export function linkOrigin(env: Env, req: Request): string | null {
  return appOrigin(env, req);
}

/**
 * Creates a token for the login. Older links of the same purpose stay valid until they
 * expire (a new request must not kill the link someone is about to use). Rows older than
 * a day are dropped. Returns null, and nothing is stored, while an email of this kind
 * went out less than RESEND_COOLDOWN_MS ago or DAILY_CAP went out in the last day. The
 * check and the insert are one statement, so two racing requests cannot both pass it.
 */
async function issueToken(env: Env, userId: string, purpose: EmailPurpose): Promise<string | null> {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const token = newToken();
  const [, inserted] = await env.DB.batch([
    env.DB.prepare("DELETE FROM email_tokens WHERE user_id = ? AND purpose = ? AND created_at <= ?").bind(
      userId,
      purpose,
      iso(now - DAILY_WINDOW_MS),
    ),
    env.DB.prepare(
      `INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
        WHERE (SELECT COUNT(*) FROM email_tokens WHERE user_id = ?2 AND purpose = ?3) < ?6
          AND NOT EXISTS (SELECT 1 FROM email_tokens WHERE user_id = ?2 AND purpose = ?3 AND created_at > ?7)`,
    ).bind(
      await hashToken(token),
      userId,
      purpose,
      iso(now + TOKEN_TTL_MS[purpose]),
      iso(now),
      DAILY_CAP,
      iso(now - RESEND_COOLDOWN_MS),
    ),
  ]);
  return inserted.meta.changes ? token : null;
}

/**
 * After an email that did not go out, the link just issued must not work:
 * - "capped" (the global cap refused it, no slot was taken): the row is deleted, so it
 *   counts toward neither the cooldown nor DAILY_CAP and a request goes through as soon
 *   as the cap frees up;
 * - "failed" (the provider failed after a slot was taken): the row stays but expires
 *   now, so it still counts toward the cooldown and DAILY_CAP. An address the provider
 *   refuses, or an outage, then costs at most DAILY_CAP slots per login and kind a day
 *   of the global budget, however often someone asks.
 */
async function voidToken(
  env: Env,
  token: string,
  userId: string,
  purpose: EmailPurpose,
  outcome: Exclude<SendOutcome, "sent">,
): Promise<void> {
  const hash = await hashToken(token);
  if (outcome === "capped") {
    await env.DB.prepare("DELETE FROM email_tokens WHERE token_hash = ? AND user_id = ? AND purpose = ?")
      .bind(hash, userId, purpose)
      .run();
  } else {
    await env.DB.prepare("UPDATE email_tokens SET expires_at = ? WHERE token_hash = ? AND user_id = ? AND purpose = ?")
      .bind(new Date().toISOString(), hash, userId, purpose)
      .run();
  }
}

/**
 * Consumes a token of this purpose: deleted whether or not it has expired, so it can
 * never be used twice. Returns the login id, or null for an unknown, used, expired or
 * other-purpose token.
 */
async function consumeToken(env: Env, token: string, purpose: EmailPurpose): Promise<string | null> {
  const row = await env.DB.prepare(
    "DELETE FROM email_tokens WHERE token_hash = ? AND purpose = ? RETURNING user_id, expires_at",
  )
    .bind(await hashToken(token), purpose)
    .first<{ user_id: string; expires_at: string }>();
  if (!row || row.expires_at <= new Date().toISOString()) return null;
  return row.user_id;
}

/** A token from a request body: a short base64url string, or a 400. */
function requireToken(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{20,100}$/.test(value)) throw new HttpError(400, INVALID_LINK);
  return value;
}

function resetEmail(to: string, link: string): EmailMessage {
  return {
    to,
    subject: "Reset your Naykit password",
    text: [
      "Someone (hopefully you) asked to reset the password of your Naykit account.",
      "",
      "Open this link within 30 minutes to choose a new password:",
      link,
      "",
      "If you did not ask for this, ignore this email: your password stays as it is.",
      "",
      "Naykit",
    ].join("\n"),
  };
}

/** "13 January 2027" (UTC), for the read-only date in the verify email. */
function longDate(iso: string): string {
  // The deadline is to the minute (verification.ts): name the time too, or "by 26
  // December" reads as the whole day.
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${day}, ${time} UTC`;
}

/**
 * @param deadline the owner's read-only date (verification.ts verifyDeadline); null for a
 *   member or viewer, whose login the gate does not lock.
 */
function verifyEmailMessage(to: string, link: string, deadline: string | null): EmailMessage {
  return {
    to,
    subject: "Confirm your email for Naykit",
    text: [
      "Please confirm that this is your email address for Naykit:",
      link,
      "",
      ...(deadline
        ? [
            `Please confirm by ${longDate(deadline)}. Until then everything works; after that your account becomes read-only until you confirm (nothing is deleted).`,
            "",
          ]
        : []),
      "The link works for 24 hours; a new one can be sent from the app. If you did not sign up for Naykit, ignore this email.",
      "",
      "Naykit",
    ].join("\n"),
  };
}

/**
 * POST /api/auth/password-reset/request - { email, turnstile_token? }. The same 200
 * whether or not the address has an account (the per-IP limit is in index.ts).
 */
export async function requestPasswordReset(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson<{ email?: unknown; turnstile_token?: unknown }>(req);
  const email = requireString(body.email, "email", { max: 254 }).toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpError(400, "Please enter a valid email address");
  await requireTurnstile(env, req, body.turnstile_token, "reset");
  // Per address, whatever the IP; the same for addresses with and without an account.
  if (!(await allowEmailAttempt(env, "pwreset", email))) {
    throw new HttpError(429, "Too many requests for this email. Wait a minute and try again.");
  }
  const origin = linkOrigin(env, req);
  if (origin) ctx.waitUntil(sendResetLink(env, email, origin));
  return json({ ok: true, message: "If an account uses that email, a link to reset the password is on its way." });
}

async function sendResetLink(env: Env, email: string, origin: string): Promise<void> {
  try {
    const user = await env.DB.prepare("SELECT id, email FROM users WHERE email = ?").bind(email).first<{ id: string; email: string }>();
    if (!user) return;
    const token = await issueToken(env, user.id, "reset");
    if (!token) return;
    const outcome = await sendEmailQuietly(env, resetEmail(user.email, `${origin}/reset#${token}`), "reset");
    if (outcome !== "sent") await voidToken(env, token, user.id, "reset", outcome);
  } catch (e) {
    console.error("password reset: could not issue a link:", e instanceof Error ? e.message : "unknown error");
  }
}

/**
 * POST /api/auth/password-reset/confirm - { token, password, revoke_api_keys? }.
 * Sets the password and signs the login out everywhere (sessions, OAuth apps and,
 * unless revoke_api_keys is false, API keys), as a password change does. The person
 * then signs in with the new password. The link proves the mailbox, so the email
 * counts as verified too.
 */
export async function confirmPasswordReset(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const body = await readJson<{ token?: unknown; password?: unknown; revoke_api_keys?: unknown }>(req);
  const token = requireToken(body.token);
  const password = requireString(body.password, "password", NEW_PASSWORD_RULES);
  // Hash first: a password that fails here (or a slow hash) must not burn the token.
  const passwordHash = await hashPassword(password);
  const userId = await consumeToken(env, token, "reset");
  if (!userId) throw new HttpError(400, INVALID_LINK);

  const now = new Date().toISOString();
  // A reset always removes "Continue with Google" links too (the 6th result): whoever
  // reset the password reads the mailbox; a Google account someone else connected must go.
  const results = await env.DB.batch([
    ...cutAccessStatements(env, userId, now, body.revoke_api_keys !== false, passwordHash, true),
    env.DB.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").bind(now, userId),
    env.DB.prepare("DELETE FROM email_tokens WHERE user_id = ? AND purpose = 'reset'").bind(userId),
  ]);
  await closeLoginSockets(env, userId);
  const googleRemoved = (results[5].meta.changes ?? 0) > 0;
  const keysRevoked = body.revoke_api_keys !== false ? (results[2].meta.changes ?? 0) : 0;
  await inBackground(ctx, async () => {
    await notifyPasswordChanged(env, userId, "reset", req, googleRemoved, keysRevoked);
    // A reset proves the mailbox: an owner confirmed by it now gets the welcome.
    await sendWelcomeIfDue(env, userId, req);
  });
  return json({ ok: true });
}

/**
 * POST /api/auth/verify-email - { token }: marks the login's email as verified (and, for an
 * owner, sends the welcome after the answer: lib/onboarding.ts).
 */
export async function verifyEmail(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const body = await readJson<{ token?: unknown }>(req);
  const token = requireToken(body.token);
  const userId = await consumeToken(env, token, "verify");
  if (!userId) throw new HttpError(400, INVALID_LINK);
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").bind(
      new Date().toISOString(),
      userId,
    ),
    env.DB.prepare("DELETE FROM email_tokens WHERE user_id = ? AND purpose = 'verify'").bind(userId),
  ]);
  await inBackground(ctx, () => sendWelcomeIfDue(env, userId, req));
  return json({ ok: true });
}

/**
 * Sends a verification link to a login that has not verified yet (after registration).
 * Never fails the caller.
 */
export async function sendVerificationQuietly(env: Env, userId: string, origin: string): Promise<void> {
  try {
    const user = await env.DB.prepare("SELECT email, account_id, created_at FROM users WHERE id = ? AND email_verified_at IS NULL")
      .bind(userId)
      .first<{ email: string; account_id: string | null; created_at: string | null }>();
    if (!user) return;
    const token = await issueToken(env, userId, "verify");
    if (!token) return;
    const deadline = user.account_id ? null : verifyDeadline({ ownerEmail: { verified: false, createdAt: user.created_at } });
    const outcome = await sendEmailQuietly(env, verifyEmailMessage(user.email, `${origin}/verify#${token}`, deadline), "verify");
    if (outcome !== "sent") await voidToken(env, token, userId, "verify", outcome);
  } catch (e) {
    console.error("verification: could not issue a link:", e instanceof Error ? e.message : "unknown error");
  }
}

/** POST /api/account/verify-email/resend - a new link to the signed-in login's own address. */
export async function resendVerification(req: Request, who: Identity, env: Env): Promise<Response> {
  const user = await env.DB.prepare("SELECT email, email_verified_at FROM users WHERE id = ?")
    .bind(who.actorId)
    .first<{ email: string; email_verified_at: string | null }>();
  // Only the owner's own address decides the read-only date (verification.ts).
  const ownerDeadline = who.role === "owner" ? verifyDeadline(who) : null;
  // A date already gone would read "everything works until then": leave it out.
  const deadline = ownerDeadline && Date.parse(ownerDeadline) > Date.now() ? ownerDeadline : null;
  if (!user) throw new HttpError(401, "Not authenticated");
  if (user.email_verified_at) return json({ ok: true, email_verified: true });
  const origin = linkOrigin(env, req);
  if (!origin) throw new HttpError(503, "The email could not be sent right now. Please try again later.");
  const token = await issueToken(env, who.actorId, "verify");
  if (!token) {
    throw new HttpError(
      429,
      "No new email right now: wait a minute, or until tomorrow if you already asked several times today.",
    );
  }
  try {
    await sendEmail(env, verifyEmailMessage(user.email, `${origin}/verify#${token}`, deadline), "verify");
  } catch (e) {
    // The global daily cap (EmailCapReached) answers the same 503 as a provider
    // failure, so the answer tells nothing more than "not now". This link never went
    // out: it stops working (deleted when capped, expired but counted when failed).
    await voidToken(env, token, who.actorId, "verify", sendFailure(e));
    throw new HttpError(503, "The email could not be sent right now. Please try again later.");
  }
  return json({ ok: true, email_verified: false });
}
