// "Continue with Google": OpenID Connect, authorization code flow with PKCE, server side.
// Off unless GOOGLE_CLIENT_ID (vars) and GOOGLE_CLIENT_SECRET (secret) are both set
// (lib/flags.ts googleEnabled); off, every route here answers 404.
//
//   GET    /api/auth/google/start[?link=1]   302 to Google (link=1: connect to the signed-in login)
//   GET    /api/auth/google/callback         Google sends the browser back here
//   GET    /api/account/sign-in-methods       the signed-in login's password/Google status
//   DELETE /api/account/sign-in-methods/google  disconnect Google from the signed-in login
//
// State: `start` makes a random state, nonce and PKCE verifier and keeps them in a short
// (10 min) HttpOnly, Secure, SameSite=Lax `__Host-` cookie, HMAC-signed with a key of its
// own (HKDF from JWT_SECRET, info "google-oidc-state-v1"). The callback checks the
// signature and the state (constant time), clears the cookie whatever happens, exchanges
// the code at Google's token endpoint (client secret + code_verifier) and reads the
// id_token from that TLS response (OIDC Core 3.1.3.7: received directly from the token
// endpoint, its TLS server validation stands in for the signature check). It then checks
// iss, aud (and azp), exp, nonce and email_verified === true.
//
// Which login it opens:
//  1. (google, sub) already linked: that login.
//  2. A login with the same email (lower case, as registration stores it): Google has
//     proved the person reads that mailbox, so it is linked and its email counts as
//     verified. PRE-HIJACK DEFENCE: an OWNER whose email was never verified may have been
//     registered by someone else with a password they know. Before linking, that password
//     is voided (auth.ts unusablePasswordHash) and every session, API key and OAuth token
//     of the login is revoked (account.ts cutAccessStatements); the person can set a
//     password with "Forgot password?". Members and viewers were created by their owner,
//     not self-registered, so they are linked without touching the password.
//  3. No login with that email: a new owner account, as registration makes it (starter
//     board, plan Free, onboarding), email verified, no password. The Terms were not
//     ticked, so the Terms gate (index.ts TERMS_OPEN, User.terms_pending) asks first.
// Then a session exactly as a password login makes it (createSessionToken, recordSignIn).
//
// Errors come back to the app as ?google_error=<code> (never the provider's text).
import type { Env } from "../env.ts";
import {
  createSessionToken,
  readSessionCookie,
  resolveSession,
  sessionCookie,
  timingSafeEqual,
  unusablePasswordHash,
  hasUsablePassword,
  type Identity,
} from "../auth.ts";
import { googleEnabled } from "../lib/flags.ts";
import { hosts } from "../hosts.ts";
import { allow, allowEmailAttempt, clientIp } from "../ratelimit.ts";
import { derivedKey, inBackground, notifyGoogleLinked, recordSignIn } from "../lib/notifications.ts";
import { HttpError, isUniqueViolation, json, newId } from "../util.ts";
import { closeLoginSockets, cutAccessStatements, NO_PASSWORD_YET } from "./account.ts";
import { defaultBoardStatements, EMAIL_RE } from "./auth.ts";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);

/** `__Host-`: Secure, Path=/, no Domain, like the session cookie (auth.ts). */
export const STATE_COOKIE = "__Host-tm_google";
const STATE_TTL_MS = 10 * 60 * 1000;
const CALLBACK_PATH = "/api/auth/google/callback";

/** The codes the app turns into friendly text (src/googleResult.ts). */
export type GoogleError =
  | "cancelled" // the person said no at Google
  | "expired" // no, an old or a tampered state cookie: start again
  | "failed" // Google's answer could not be used
  | "unverified" // Google has not verified that email address
  | "rate_limited"
  | "linked_other" // this login is already connected to a different Google account
  | "taken" // (connect) this Google account opens another login
  | "signin_required"; // (connect) not signed in any more

interface StateData {
  /** state */
  s: string;
  /** nonce */
  n: string;
  /** PKCE code_verifier */
  v: string;
  /** "in": sign in or sign up; "link": connect to login `u` */
  m: "in" | "link";
  u?: string;
  /** expires (ms) */
  x: number;
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const enc = (s: string) => new TextEncoder().encode(s);
const stateKey = (env: Env) => derivedKey(env, "google-oidc-state-v1");

async function signState(env: Env, data: StateData): Promise<string> {
  const body = b64url(enc(JSON.stringify(data)));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await stateKey(env), enc(body)));
  return `${body}.${b64url(mac)}`;
}

/** The cookie's data when its signature holds and it has not expired, else null. */
async function readState(env: Env, raw: string | null): Promise<StateData | null> {
  if (!raw || raw.length > 2000) return null;
  const [body, mac, extra] = raw.split(".");
  if (!body || !mac || extra !== undefined) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await stateKey(env), fromB64url(mac), enc(body));
    if (!ok) return null;
    const data = JSON.parse(new TextDecoder().decode(fromB64url(body))) as StateData;
    if (typeof data.s !== "string" || typeof data.n !== "string" || typeof data.v !== "string") return null;
    if (data.m !== "in" && data.m !== "link") return null;
    if (typeof data.x !== "number" || data.x < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

function stateCookie(value: string): string {
  return [`${STATE_COOKIE}=${value}`, "HttpOnly", "Secure", "SameSite=Lax", "Path=/", `Max-Age=${STATE_TTL_MS / 1000}`].join("; ");
}

function clearStateCookie(): string {
  return [`${STATE_COOKIE}=`, "HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=0"].join("; ");
}

/** The app's origin: APP_HOST when set (hosts.ts), else the request's own. */
function appOrigin(env: Env, url: URL): string {
  const { app } = hosts(env);
  return app ? `https://${app}` : url.origin;
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

/** Where the browser goes back to in the app, with a result or an error code. */
function back(origin: string, mode: StateData["m"], result: { error?: GoogleError; linked?: boolean }): string {
  const target = new URL(mode === "link" ? "/settings/account" : "/", origin);
  if (result.error) target.searchParams.set("google_error", result.error);
  else if (result.linked) target.searchParams.set("google", "linked");
  return target.toString();
}

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc(s)));
}

const notFound = () => json({ error: "Not found" }, { status: 404 });

/** GET /api/auth/google/start[?link=1] */
export async function googleStart(req: Request, env: Env, url: URL): Promise<Response> {
  if (!googleEnabled(env)) return notFound();
  // The state cookie must live on the host Google sends the browser back to.
  const { app } = hosts(env);
  if (app && url.hostname.toLowerCase() !== app) {
    return redirect(`https://${app}${url.pathname}${url.search}`);
  }
  const origin = appOrigin(env, url);
  const link = url.searchParams.get("link") === "1";
  let actor: string | undefined;
  if (link) {
    const token = readSessionCookie(req);
    const who = token ? await resolveSession(token, env) : null;
    if (!who) return redirect(back(origin, "in", { error: "signin_required" }));
    actor = who.actorId;
  }
  const data: StateData = { s: randomToken(), n: randomToken(), v: randomToken(), m: link ? "link" : "in", x: Date.now() + STATE_TTL_MS };
  if (actor) data.u = actor;

  const auth = new URL(GOOGLE_AUTH_URL);
  auth.searchParams.set("client_id", env.GOOGLE_CLIENT_ID!.trim());
  auth.searchParams.set("redirect_uri", `${origin}${CALLBACK_PATH}`);
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("scope", "openid email");
  auth.searchParams.set("state", data.s);
  auth.searchParams.set("nonce", data.n);
  auth.searchParams.set("code_challenge", b64url(await sha256(data.v)));
  auth.searchParams.set("code_challenge_method", "S256");
  auth.searchParams.set("prompt", "select_account");
  return redirect(auth.toString(), [stateCookie(await signState(env, data))]);
}

interface GoogleClaims {
  sub: string;
  email: string;
}

/** Exchanges the code and checks the id_token; null when anything is off. */
async function exchange(env: Env, origin: string, code: string, state: StateData): Promise<GoogleClaims | "unverified" | null> {
  const clientId = env.GOOGLE_CLIENT_ID!.trim();
  let idToken: unknown;
  try {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
        redirect_uri: `${origin}${CALLBACK_PATH}`,
        code_verifier: state.v,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(`google: token endpoint answered ${res.status}`);
      return null;
    }
    idToken = ((await res.json()) as { id_token?: unknown }).id_token;
  } catch (e) {
    console.warn("google: token exchange failed:", e instanceof Error ? e.name : "unknown error");
    return null;
  }
  if (typeof idToken !== "string") return null;
  const claims = decodeJwtPayload(idToken);
  if (!claims) return null;

  const aud = claims.aud;
  const audOk = typeof aud === "string" ? aud === clientId : Array.isArray(aud) && aud.includes(clientId);
  const multiAud = Array.isArray(aud) && aud.length > 1;
  if (
    typeof claims.iss !== "string" ||
    !GOOGLE_ISSUERS.has(claims.iss) ||
    !audOk ||
    ((multiAud || claims.azp !== undefined) && claims.azp !== clientId) ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 <= Date.now() ||
    typeof claims.nonce !== "string" ||
    !timingSafeEqual(enc(claims.nonce), enc(state.n)) ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    claims.sub.length > 255 ||
    typeof claims.email !== "string"
  ) {
    return null;
  }
  if (claims.email_verified !== true) return "unverified";
  const email = claims.email.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return null;
  return { sub: claims.sub, email };
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** GET /api/auth/google/callback */
export async function googleCallback(req: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  if (!googleEnabled(env)) return notFound();
  const origin = appOrigin(env, url);
  const state = await readState(env, readCookie(req, STATE_COOKIE));
  const mode = state?.m ?? "in";
  // The state cookie is single use: cleared on every answer from here on.
  const fail = (error: GoogleError) => redirect(back(origin, mode, { error }), [clearStateCookie()]);

  if (!(await allow(env.AUTH_LIMITER, `auth:${clientIp(req)}`))) return fail("rate_limited");
  const given = url.searchParams.get("state") ?? "";
  if (!state || !timingSafeEqual(await sha256(given), await sha256(state.s))) return fail("expired");
  if (url.searchParams.get("error")) return fail("cancelled");
  const code = url.searchParams.get("code");
  if (!code || code.length > 2000) return fail("failed");

  const claims = await exchange(env, origin, code, state);
  if (claims === "unverified") return fail("unverified");
  if (!claims) return fail("failed");
  if (!(await allowEmailAttempt(env, "google", claims.email))) return fail("rate_limited");

  if (state.m === "link") {
    const token = readSessionCookie(req);
    const who = token ? await resolveSession(token, env) : null;
    if (!who || who.actorId !== state.u) return fail("signin_required");
    const linked = await linkToLogin(env, who, claims);
    if (linked !== "ok") return fail(linked);
    await inBackground(ctx, () => notifyGoogleLinked(env, who.actorId, req));
    return redirect(back(origin, "link", { linked: true }), [clearStateCookie()]);
  }

  const found = await resolveLogin(env, claims);
  if (typeof found === "string") return fail(found);
  const ua = req.headers.get("user-agent");
  const sessionToken = await createSessionToken(found.userId, env, { userAgent: ua, issuedAt: found.issuedAt });
  await inBackground(ctx, () => recordSignIn(env, found.userId, ua, req));
  return redirect(back(origin, "in", {}), [clearStateCookie(), sessionCookie(sessionToken)]);
}

interface LoginRow {
  id: string;
  account_id: string | null;
  email_verified_at: string | null;
}

const identityOf = (env: Env, sub: string) =>
  env.DB.prepare("SELECT user_id FROM user_identities WHERE provider = 'google' AND subject = ?").bind(sub).first<{ user_id: string }>();

const insertIdentity = (env: Env, userId: string, claims: GoogleClaims) =>
  env.DB.prepare("INSERT INTO user_identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)").bind(
    claims.sub,
    userId,
    claims.email,
  );

/**
 * The login (google, sub) opens, linking or creating it as the top of this file says.
 * `issuedAt` is set when the login's sessions were just cut (the new one must be dated
 * after the cut, see auth.ts resolveSession).
 */
async function resolveLogin(
  env: Env,
  claims: GoogleClaims,
  retried = false,
): Promise<{ userId: string; issuedAt?: number } | GoogleError> {
  const known = await identityOf(env, claims.sub);
  if (known) return { userId: known.user_id };

  const row = await env.DB.prepare("SELECT id, account_id, email_verified_at FROM users WHERE email = ?")
    .bind(claims.email)
    .first<LoginRow>();
  try {
    if (row) {
      const other = await env.DB.prepare("SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'google'")
        .bind(row.id)
        .first();
      if (other) return "linked_other";
      const now = new Date().toISOString();
      const verify = env.DB.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").bind(now, row.id);
      if (row.account_id === null && row.email_verified_at === null) {
        // Pre-hijack defence (see the top of this file): void the password and cut every
        // way in, in one batch with the link.
        await env.DB.batch([
          ...cutAccessStatements(env, row.id, now, true, unusablePasswordHash()),
          env.DB.prepare("DELETE FROM email_tokens WHERE user_id = ?").bind(row.id),
          verify,
          insertIdentity(env, row.id, claims),
        ]);
        await closeLoginSockets(env, row.id);
        return { userId: row.id, issuedAt: Math.floor(Date.parse(now) / 1000) + 1 };
      }
      await env.DB.batch([verify, insertIdentity(env, row.id, claims)]);
      return { userId: row.id };
    }

    // A new owner account, as routes/auth.ts register() makes it (no Terms recorded:
    // the gate asks after sign-in).
    const id = newId();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, password_hash, email_verified_at) VALUES (?, ?, ?, ?)").bind(
        id,
        claims.email,
        unusablePasswordHash(),
        new Date().toISOString(),
      ),
      insertIdentity(env, id, claims),
      ...defaultBoardStatements(env, id),
    ]);
    return { userId: id };
  } catch (e) {
    // The same person finishing two sign-ins at once: one batch won; read what it made.
    if (!retried && isUniqueViolation(e)) return resolveLogin(env, claims, true);
    throw e;
  }
}

/** Connects Google to the signed-in login (Settings > Account > Connect Google). */
async function linkToLogin(env: Env, who: Identity, claims: GoogleClaims): Promise<"ok" | GoogleError> {
  const known = await identityOf(env, claims.sub);
  if (known) return known.user_id === who.actorId ? "ok" : "taken";
  const mine = await env.DB.prepare("SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'google'")
    .bind(who.actorId)
    .first();
  if (mine) return "linked_other";
  try {
    await env.DB.batch([
      insertIdentity(env, who.actorId, claims),
      // The same address as the login's: Google has just proved the mailbox.
      env.DB.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ? AND email = ?").bind(
        new Date().toISOString(),
        who.actorId,
        claims.email,
      ),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) return "taken";
    throw e;
  }
  return "ok";
}

// ---- Settings > Account > Sign-in methods (the signed-in login's own) ----------------

/** GET /api/account/sign-in-methods */
export async function listSignInMethods(who: Identity, env: Env): Promise<Response> {
  if (!googleEnabled(env)) return notFound();
  const user = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(who.actorId).first<{ password_hash: string }>();
  if (!user) throw new HttpError(401, "Not authenticated");
  const google = await env.DB.prepare(
    "SELECT email, created_at FROM user_identities WHERE user_id = ? AND provider = 'google'",
  )
    .bind(who.actorId)
    .first<{ email: string | null; created_at: string }>();
  return json({ has_password: hasUsablePassword(user.password_hash), google: google ?? null });
}

/** DELETE /api/account/sign-in-methods/google */
export async function disconnectGoogle(who: Identity, env: Env): Promise<Response> {
  if (!googleEnabled(env)) return notFound();
  // One statement: deleted only while the login still has a password, so it can never
  // be left with no way in.
  const res = await env.DB.prepare(
    `DELETE FROM user_identities
      WHERE user_id = ?1 AND provider = 'google'
        AND (SELECT password_hash FROM users WHERE id = ?1) LIKE 'pbkdf2$%'`,
  )
    .bind(who.actorId)
    .run();
  if (res.meta.changes) return json({ ok: true });
  const linked = await env.DB.prepare("SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'google'")
    .bind(who.actorId)
    .first();
  if (!linked) throw new HttpError(404, "Google sign-in is not connected");
  throw new HttpError(409, `${NO_PASSWORD_YET} Then you can disconnect Google.`);
}
