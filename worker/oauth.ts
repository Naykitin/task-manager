import { SignJWT, jwtVerify } from "jose";
import type { Env } from "./env.ts";
import {
  ALL_SCOPES,
  parseScopes,
  randomToken,
  sha256Hex,
  type Scope,
} from "./apikeys.ts";
import {
  IDENTITY_COLUMNS,
  identityFromRow,
  resolveSession,
  readSessionCookie,
  sessionCookie,
  createSessionToken,
  hasUsablePassword,
  verifyPassword,
  type IdentityRow,
} from "./auth.ts";
import { DUMMY_PASSWORD_HASH } from "./routes/auth.ts";
import { cleanLine, HttpError, newId, readBodyText } from "./util.ts";

/** OAuth requests are small forms and JSON documents. */
const OAUTH_MAX_BODY_BYTES = 64_000;
import { effectiveScopes } from "./permissions.ts";
import { pendingTerms } from "./lib/terms.ts";
import { requireTurnstile, TURNSTILE_ORIGIN, turnstileSiteKey } from "./lib/turnstile.ts";
import { allow, allowLoginAttempt, clientIp } from "./ratelimit.ts";
import { PLAN_SQL, parsePlan } from "./plan.ts";
import { inBackground, notifyNativeSignIn, notifyOAuthGrant, recordSignIn } from "./lib/notifications.ts";
import { APP_SCOPE } from "./nativeAuth.ts";
import { closeLoginSockets } from "./routes/account.ts";
import { GOOGLE_ERRORS } from "../shared/googleErrors.ts";
import { emailFlowsEnabled, googleEnabled } from "./lib/flags.ts";
import { hosts } from "./hosts.ts";

// ---------------------------------------------------------------------------
// OAuth 2.1 authorization server for remote MCP clients (Claude.ai, ChatGPT,
// ...): discovery metadata (RFC 8414 / RFC 9728), dynamic client registration
// (RFC 7591), authorization code + PKCE (S256 only), refresh-token rotation.
// Public clients only (token_endpoint_auth_method = none). The login/consent
// page is rendered by the Worker itself and reuses email+password accounts.
//
// Our own native apps use the same server as built-in clients (first_party): their one
// scope is "app" (nativeAuth.ts), and every signed-in device is its own grant (grant_id),
// revoked alone. MCP apps are revoked per app.
// ---------------------------------------------------------------------------

const CODE_TTL_MS = 10 * 60_000;
/** Our own app exchanges at once; a short life leaves little time to talk someone out of the code. */
const NATIVE_CODE_TTL_MS = 60_000;
/** How long after a refresh its lost answer may be asked for again (see lostSuccessor). */
const LOST_ANSWER_MS = 10 * 60_000;
/** Devices one login may have signed in at once; the longest unused makes room for a new one. */
const MAX_DEVICES = 20;
const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_MS = 30 * 24 * 3600_000;
// Dynamic registration is open (MCP clients register themselves), so the table is capped.
// When it is full, only a client nobody uses (no live token, no pending code) may be
// evicted; a connected app is never removed to make room (registration answers 503).
const MAX_CLIENTS = 20_000;
/**
 * Apps one login may have connected at once: keeps self-approved clients from filling the
 * table (Free: 5, so filling it takes thousands of accounts, each behind Turnstile).
 */
const MAX_GRANTS_PER_USER = 20;
const MAX_GRANTS_FREE = 5;

async function maxGrants(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT ${PLAN_SQL} AS plan FROM users u WHERE u.id = ?`).bind(userId).first<{ plan: string }>();
  return parsePlan(row?.plan) === "free" ? MAX_GRANTS_FREE : MAX_GRANTS_PER_USER;
}

/**
 * Other apps this login has connected (a live token) or just approved (a code not yet
 * exchanged). Codes count too: otherwise many approvals made before any exchange would
 * all pass the cap. Our own native apps (scope "app") are not connected apps.
 */
async function connectedApps(env: Env, userId: string, exceptClientId: string, withCodes = true): Promise<number> {
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM (
       SELECT client_id FROM oauth_tokens
        WHERE user_id = ?1 AND client_id <> ?2 AND scopes <> 'app' AND revoked_at IS NULL AND refresh_expires_at > ?3
       ${withCodes ? "UNION SELECT client_id FROM oauth_codes WHERE user_id = ?1 AND client_id <> ?2 AND scopes <> 'app' AND expires_at > ?3" : ""})`,
  )
    .bind(userId, exceptClientId, now)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
const REQUEST_AUD = "oauth-authorize";

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization, mcp-protocol-version",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

function originOf(req: Request): string {
  return new URL(req.url).origin;
}

function oauthJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS,
    },
  });
}

function oauthError(error: string, description: string, status = 400): Response {
  return oauthJson({ error, error_description: description }, status);
}

// ---- Discovery -------------------------------------------------------------

function protectedResourceMetadata(req: Request): Response {
  const origin = originOf(req);
  return oauthJson({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Naykit MCP",
  });
}

function authServerMetadata(req: Request): Response {
  const origin = originOf(req);
  return oauthJson({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ALL_SCOPES,
    authorization_response_iss_parameter_supported: true,
  });
}

/** Value for the WWW-Authenticate header on 401s from /mcp. */
export function mcpChallenge(req: Request): string {
  return `Bearer realm="task-manager-mcp", resource_metadata="${originOf(req)}/.well-known/oauth-protected-resource"`;
}

// ---- Dynamic client registration -------------------------------------------

const BLOCKED_SCHEMES = new Set([
  "javascript:", "data:", "file:", "vbscript:", "blob:", "about:",
  "intent:", "content:", "ws:", "wss:", "ftp:", "ftps:",
]);

function validRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 500) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (BLOCKED_SCHEMES.has(u.protocol) || u.protocol.startsWith("ms-")) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") {
    return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  }
  // Custom scheme for native apps (must start with letter, alphanumeric, no uppercase)
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol);
}

/** Matches requested redirect URI against registered URIs, supporting RFC 8252 loopback ports. */
function matchRedirectUri(registeredUris: string[], requestedUri: string): boolean {
  if (registeredUris.includes(requestedUri)) return true;
  try {
    const req = new URL(requestedUri);
    // RFC 8252 Section 7.3: loopback IP literals allow arbitrary ephemeral ports
    if (req.protocol === "http:" && (req.hostname === "127.0.0.1" || req.hostname === "[::1]")) {
      return registeredUris.some((reg) => {
        try {
          const r = new URL(reg);
          return (
            r.protocol === "http:" &&
            r.hostname === req.hostname &&
            r.pathname === req.pathname
          );
        } catch {
          return false;
        }
      });
    }
  } catch {
    return false;
  }
  return false;
}

async function register(req: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = JSON.parse(await readBodyText(req, OAUTH_MAX_BODY_BYTES));
  } catch (e) {
    if (e instanceof HttpError && e.status === 413) return oauthError("invalid_client_metadata", "Body is too large", 413);
    return oauthError("invalid_client_metadata", "Body must be JSON");
  }
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(validRedirectUri)) {
    return oauthError("invalid_redirect_uri", "redirect_uris must be 1-5 valid https/loopback/custom-scheme URIs");
  }
  if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") {
    return oauthError("invalid_client_metadata", "Only token_endpoint_auth_method=none (public clients with PKCE) is supported");
  }
  const name =
    typeof body.client_name === "string" && cleanLine(body.client_name)
      ? cleanLine(body.client_name).slice(0, 100)
      : "MCP client";

  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_clients").first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_CLIENTS) {
    const now = new Date().toISOString();
    const unused = await env.DB.prepare(
      `SELECT c.client_id FROM oauth_clients c
        WHERE c.first_party = 0
          AND NOT EXISTS (SELECT 1 FROM oauth_tokens t
                           WHERE t.client_id = c.client_id AND t.revoked_at IS NULL AND t.refresh_expires_at > ?1)
          AND NOT EXISTS (SELECT 1 FROM oauth_codes k WHERE k.client_id = c.client_id AND k.expires_at > ?1)
        ORDER BY c.created_at ASC LIMIT 1`,
    )
      .bind(now)
      .first<{ client_id: string }>();
    if (!unused) {
      const res = oauthJson({ error: "temporarily_unavailable", error_description: "Registration is temporarily unavailable" }, 503);
      res.headers.set("retry-after", "3600");
      console.warn("oauth: client table full, registration refused");
      return res;
    }
    // D1 does not reliably cascade: its dead tokens and expired codes go with it.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM oauth_tokens WHERE client_id = ?").bind(unused.client_id),
      env.DB.prepare("DELETE FROM oauth_codes WHERE client_id = ?").bind(unused.client_id),
      env.DB.prepare("DELETE FROM oauth_clients WHERE client_id = ?").bind(unused.client_id),
    ]);
  }

  const clientId = newId();
  await env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES (?, ?, ?)")
    .bind(clientId, name, JSON.stringify(uris))
    .run();
  return oauthJson(
    {
      client_id: clientId,
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id_issued_at: Math.floor(Date.now() / 1000),
    },
    201,
  );
}

// ---- Authorization endpoint (login + consent page) -------------------------

interface Client {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  /** Our own native app (built in, never registered). */
  first_party: boolean;
}

async function loadClient(env: Env, clientId: string | null | undefined): Promise<Client | null> {
  if (!clientId) return null;
  const row = await env.DB.prepare(
    "SELECT client_id, client_name, redirect_uris, first_party FROM oauth_clients WHERE client_id = ?",
  )
    .bind(clientId)
    .first<{ client_id: string; client_name: string; redirect_uris: string; first_party: number }>();
  if (!row) return null;
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris) as string[], first_party: row.first_party === 1 };
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * The consent and error pages' only stylesheet. Their CSP allows exactly this text by
 * hash (no inline styles otherwise); test/oauth-clients.test.ts recomputes the hash, so
 * an edit here without a new CONSENT_STYLE_HASH fails the tests.
 */
export const CONSENT_STYLE = `@font-face{font-family:Questrial;src:url("/fonts/questrial.woff2") format("woff2");font-display:swap}
:root{color-scheme:light dark;--bg:#efede8;--panel:#fbfaf7;--raise:#e5e1da;--line:#d3cec5;--text:#1a1d24;--dim:#52565e;--solid:#1a1d24;--on:#fbfaf7;--link:#4059d8;--bad:#b3263a}
@media (prefers-color-scheme:dark){:root{--bg:#121316;--panel:#1a1c20;--raise:#22252a;--line:#2d3036;--text:#ece9e3;--dim:#a3a6ab;--solid:#ece9e3;--on:#1a1d24;--link:#93a8ff;--bad:#ff8b95}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif;padding:1.5rem 1rem}
main{width:100%;max-width:26rem;margin:auto;overflow-wrap:anywhere}
.top{display:flex;justify-content:space-between;align-items:flex-end}
.brand{display:flex;align-items:center;gap:.5rem;font:1.1rem Questrial,system-ui,sans-serif;padding-bottom:1rem}
.wave{margin-right:1rem}
.card{background:var(--panel);border-radius:24px;padding:1.5rem 1.25rem}
h1{font:1.6rem/1.2 Questrial,system-ui,sans-serif;margin:0 0 .75rem;text-wrap:balance}
p{margin:0 0 1rem}a{color:var(--link)}
.note{background:var(--raise);border-radius:14px;padding:.85rem 1rem;margin:0 0 1.25rem;font-size:.9rem}
.muted{color:var(--dim);font-size:.9rem}.note .muted{display:block;margin-top:.35rem}
.who{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0 1rem;margin:0 0 .5rem}
.who a,.links a{display:inline-block;padding:.7rem 0}
label{display:block;margin:0 0 .3rem;font-size:.9rem;color:var(--dim)}
input[type=email],input[type=password]{width:100%;height:50px;margin:0 0 .9rem;padding:0 .9rem;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:12px}
fieldset{border:0;margin:0 0 .5rem;padding:0}legend{padding:0;font-weight:600}
.scope{display:flex;gap:.7rem;align-items:flex-start;margin:0;padding:.55rem 0;font-size:1rem;color:var(--text)}
.scope input{width:20px;height:20px;margin:.15rem 0 0;flex:none;accent-color:var(--solid)}
.err{color:var(--bad)}code{font-size:.95em}
button,.google{display:flex;width:100%;min-height:52px;align-items:center;justify-content:center;gap:.6rem;border:0;border-radius:26px;padding:.5rem 1rem;margin-top:.6rem;font:600 1rem system-ui,sans-serif;cursor:pointer;text-decoration:none}
button.primary{background:var(--solid);color:var(--on)}
button.quiet{background:none;color:var(--dim)}
.google{background:var(--raise);color:var(--text)}
.or{text-align:center;margin:.75rem 0;color:var(--dim);font-size:.9rem}
.links{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 1rem;margin-top:.5rem}
.cf-turnstile{min-height:65px;margin-top:.2rem}
:focus-visible{outline:2px solid var(--link);outline-offset:2px}
`;
export const CONSENT_STYLE_HASH = "sha256-7/+rZuR267qSw9inadPE7apOXMqaw0EulAo/0pF8ofg=";
/** Only our own pictures, the one font and the stylesheet above. */
const CONSENT_CSP = `default-src 'none'; base-uri 'none'; img-src 'self'; font-src 'self'; style-src '${CONSENT_STYLE_HASH}'`;

function html(status: number, title: string, body: string, extra: Record<string, string> = {}): Response {
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>${CONSENT_STYLE}</style></head><body><main>
<div class="top"><div class="brand"><img src="/icons/raccoon-head.svg" alt="" width="28" height="28">Naykit</div>
<img class="wave" src="/icons/raccoon-wave.svg" alt="" width="84" height="84"></div>
<div class="card">${body}</div></main></body></html>`;
  return new Response(page, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": `${CONSENT_CSP}; frame-ancestors 'none'`,
      // NOT "no-referrer": with it a browser sends `Origin: null` on the consent form's POST
      // (Fetch spec), and authorizePost would refuse every real user as cross-origin.
      // "same-origin" still sends no Referer to other sites (the redirect target, Turnstile).
      "referrer-policy": "same-origin",
      ...extra,
    },
  });
}

function errorPage(message: string): Response {
  return html(400, "Authorization error", `<h1>Authorization error</h1><p class="err">${esc(message)}</p>`);
}

function redirectTo(redirectUri: string, params: Record<string, string | undefined>, issuer: string, extra: Record<string, string> = {}): Response {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  u.searchParams.set("iss", issuer);
  return new Response(null, { status: 303, headers: { location: u.toString(), "cache-control": "no-store", ...extra } });
}

interface AuthzRequest {
  cid: string;
  ru: string;
  cc: string;
  sc: string;
  st?: string;
  uid?: string;
  /** "Use another account" or prompt=login: the browser's own session does not count for this request. */
  sw?: true;
}

function jwtKey(env: Env): Uint8Array {
  if (!env.JWT_SECRET) throw new HttpError(500, "Server misconfigured: JWT_SECRET is not set");
  return new TextEncoder().encode(env.JWT_SECRET);
}

async function signRequest(env: Env, r: AuthzRequest): Promise<string> {
  return new SignJWT({ ...r })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(REQUEST_AUD)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(jwtKey(env));
}

export async function verifyRequest(env: Env, token: string): Promise<AuthzRequest | null> {
  try {
    const { payload } = await jwtVerify(token, jwtKey(env), { audience: REQUEST_AUD, algorithms: ["HS256"] });
    return payload as unknown as AuthzRequest;
  } catch {
    return null;
  }
}

async function sessionUser(
  req: Request,
  env: Env,
): Promise<{ id: string; email: string; readOnly: boolean; sessionId?: string } | null> {
  const token = readSessionCookie(req);
  if (!token) return null;
  const who = await resolveSession(token, env);
  if (!who) return null;
  const row = await env.DB.prepare("SELECT id, email FROM users WHERE id = ?")
    .bind(who.actorId)
    .first<{ id: string; email: string }>();
  return row
    ? { ...row, readOnly: !effectiveScopes(who, new Set<Scope>(["read", "write"])).has("write"), sessionId: who.sessionId }
    : null;
}

/**
 * Viewers are offered (and granted) the read scope only. The real limit is
 * effectiveScopes() when the token is used.
 */
async function isReadOnlyUser(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT ${IDENTITY_COLUMNS} FROM users u WHERE u.id = ?`)
    .bind(userId)
    .first<IdentityRow>();
  if (!row) return false;
  return !effectiveScopes(identityFromRow(userId, row), new Set<Scope>(["read", "write"])).has("write");
}

const SCOPE_HELP: Record<Scope, string> = {
  read: "Read your boards, tasks and time tracking",
  write: "Create and edit boards and tasks, move tasks, run timers",
  delete: "Permanently delete tasks, columns and boards",
};

function consentPage(opts: {
  client: Client;
  redirectUri: string;
  requestToken: string;
  requested: Scope[];
  user: { email: string } | null;
  /** "Use another account" was pressed: somebody is signed in, but asks for the form. */
  other?: boolean;
  /** What was typed before the page came back with an error. */
  email?: string;
  /** Turnstile site key: shows the bot check with the password form. */
  turnstileKey: string | null;
  /** Offer "Continue with Google" next to the password form. */
  google: boolean;
  /** Offer to make an account and come back to this request. */
  signUp: boolean;
  /** The server can send a password reset. */
  emailFlows: boolean;
  error?: string;
}): Response {
  const { client, redirectUri, requestToken, requested, user, other, email, turnstileKey, google, signUp, emailFlows, error } = opts;
  // The widget only goes with the password form (a signed-in user skips it).
  const turnstile = !user && turnstileKey;
  let host = redirectUri;
  try {
    host = new URL(redirectUri).host || redirectUri;
  } catch {
    /* keep raw */
  }
  const scopes = requested
    .map(
      (s) => `<label class="scope"><input type="checkbox" name="scope" value="${s}"${s === "delete" ? "" : " checked"}>
<span><strong>${s}</strong><br><span class="muted">${esc(SCOPE_HELP[s])}${s === "delete" ? " (off by default)" : ""}</span></span></label>`,
    )
    .join("");
  const reqParam = esc(encodeURIComponent(requestToken));
  const login = user
    ? `<div class="who"><span><span class="muted">Signed in as</span><br><strong>${esc(user.email)}</strong></span>
<a href="/oauth/authorize?req=${reqParam}&amp;other=1">Use another account</a></div>`
    : `${
        google && requestToken.length <= MAX_CONSENT_TOKEN
          ? `<a class="google" href="/api/auth/google/start?return=oauth&amp;req=${reqParam}"><img src="/icons/google-g.svg" alt="" width="18" height="18">Continue with Google</a>
<div class="or">or with email</div>`
          : ""
      }<label for="email">Email</label><input id="email" type="email" name="email" autocomplete="username" value="${esc(email ?? "")}" required>
<label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required>${
        turnstile
          ? `<div class="cf-turnstile" data-sitekey="${esc(turnstile)}" data-action="login" data-size="flexible"></div>`
          : ""
      }`;
  // The web app's own pages (src/connect.ts); signing up there leads back to this request.
  // With somebody signed in they would show that person's board, so not then.
  const links =
    user || other
      ? ""
      : `<div class="links">${signUp ? `<a href="/#connect=${reqParam}">Create an account</a>` : ""}${emailFlows ? '<a href="/#forgot">Forgot password?</a>' : ""}</div>`;
  // A phone app's redirect is its own scheme (Android), not a page: the browser tab closes.
  const scheme = new URL(redirectUri).protocol;
  const appScheme = client.first_party && scheme !== "http:" && scheme !== "https:" ? scheme : null;
  // A built-in client's name is ours, but its id is public: another program on the
  // device could start this, so the person is still asked every time.
  const intro = client.first_party
    ? `<h1>Sign in to ${esc(client.client_name)}</h1>
<p>An app on this device asks to be signed in to your Naykit account, with everything your login can see and do.</p>
<div class="note"><strong>Go on only if you just pressed "Sign in" or "Continue" in Naykit itself.</strong> We cannot check which app is asking.
<span class="muted">${
        appScheme
          ? "If Naykit does not open afterwards, close this page and never send its address to anyone."
          : "Never send anyone the address of the page that opens next: it would let them into your account."
      }</span></div>`
    : `<h1>Connect an app to Naykit</h1>
<p>An app that calls itself <strong>${esc(client.client_name)}</strong> wants to access your Naykit account.
<span class="muted">(The name is chosen by the app and not verified.)</span></p>
<div class="note"><strong>It will be sent to: <code>${esc(host)}</code></strong>
<span class="muted">Approve only if you started this connection and this is the address of the app you use.</span></div>`;
  const csp = [
    CONSENT_CSP,
    turnstile ? `script-src ${TURNSTILE_ORIGIN}; frame-src ${TURNSTILE_ORIGIN}; connect-src ${TURNSTILE_ORIGIN}` : null,
    // Browsers apply form-action to the redirect after the form too, so the app's scheme is
    // named. Other clients get no form-action: their redirect may hop on to any address.
    appScheme ? `form-action 'self' ${appScheme}` : null,
    "frame-ancestors 'none'",
  ];
  return html(
    200,
    client.first_party ? "Sign in" : "Authorize access",
    // The name comes from the app's own (open) registration: say so, and make the
    // destination host the thing to check, so a fake "Claude" is easy to spot.
    `${intro}
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="req" value="${esc(requestToken)}">
${login}
${client.first_party ? "" : `<fieldset><legend>Permissions</legend>${scopes}</fieldset>`}
<button class="primary" type="submit" name="decision" value="approve">${client.first_party ? (user ? "Continue" : "Sign in") : "Approve"}</button>
<button class="quiet" type="submit" name="decision" value="deny" formnovalidate>${client.first_party ? "Cancel" : "Deny"}</button></form>${links}${
      turnstile ? `<script src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>` : ""
    }`,
    { "content-security-policy": csp.filter(Boolean).join("; ") },
  );
}

/** Longer requests (a client's huge `state`) would not fit the Google state cookie (4 KB). */
export const MAX_CONSENT_TOKEN = 2400;

/** Google comes back to the app's own host: offered only there, so issuer and cookie stay the same. */
function offerGoogle(req: Request, env: Env): boolean {
  return googleEnabled(env) && onAppHost(req, env);
}

/** Pages live on the app's host only: a request begun on another one would come back with another issuer. */
function onAppHost(req: Request, env: Env): boolean {
  const { app } = hosts(env);
  return !app || new URL(req.url).hostname.toLowerCase() === app;
}

/**
 * GET /oauth/authorize?req=<token>: back from "Continue with Google" (routes/google.ts) or
 * from signing up (src/connect.ts); with &other=1, "Use another account".
 */
async function resumeAuthorize(req: Request, env: Env, token: string, googleError: string | null, switching: boolean): Promise<Response> {
  const authz = await verifyRequest(env, token);
  if (!authz) return errorPage("This authorization request expired. Please start again from your app.");
  const client = await loadClient(env, authz.cid);
  if (!client || !matchRedirectUri(client.redirect_uris, authz.ru)) return errorPage("Client is no longer valid.");
  // A sign-in with Google that went through is the account they chose; one that did not
  // leaves them where they were.
  const other = switching || (!!authz.sw && googleError !== null);
  const user = other ? null : await sessionUser(req, env);
  let requested = requestedScopes(authz.sc);
  if (user?.readOnly) requested = requested.filter((sc) => sc === "read");
  return consentPage({
    client,
    redirectUri: authz.ru,
    // Signed again for whoever is signed in now, as authorizeGet does.
    requestToken: await signRequest(env, {
      cid: authz.cid,
      ru: authz.ru,
      cc: authz.cc,
      sc: client.first_party ? APP_SCOPE : requested.join(" "),
      st: authz.st,
      uid: user?.id,
      sw: other || undefined,
    }),
    requested,
    user,
    other,
    signUp: onAppHost(req, env), emailFlows: emailFlowsEnabled(env),
    turnstileKey: turnstileSiteKey(env),
    google: offerGoogle(req, env),
    error: googleError ? (Object.hasOwn(GOOGLE_ERRORS, googleError) ? GOOGLE_ERRORS[googleError] : GOOGLE_ERRORS.failed) : undefined,
  });
}

function requestedScopes(raw: string | null): Scope[] {
  const parsed = raw ? [...parseScopes(raw)] : [];
  return parsed.length ? parsed : ["read", "write"];
}

async function authorizeGet(req: Request, env: Env): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const resumed = p.get("req");
  if (resumed !== null) return resumeAuthorize(req, env, resumed, p.get("google_error"), p.get("other") === "1");
  const client = await loadClient(env, p.get("client_id"));
  if (!client) return errorPage("Unknown client_id. The client must register first.");

  let redirectUri = p.get("redirect_uri");
  if (!redirectUri) {
    if (client.redirect_uris.length !== 1) return errorPage("redirect_uri is required.");
    redirectUri = client.redirect_uris[0];
  }
  if (!matchRedirectUri(client.redirect_uris, redirectUri)) {
    return errorPage("redirect_uri does not match a registered URI.");
  }

  const state = p.get("state") ?? undefined;
  // A malformed request is shown here, not redirected: registration is open, so a
  // redirect before any consent would make this URL an open redirect to an attacker's
  // site (RFC 9700 4.11.2). Real clients never send these.
  const fail = (_error: string, desc: string) => errorPage(`This app sent an invalid request: ${desc}.`);

  if (p.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
  const challenge = p.get("code_challenge") ?? "";
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge) || p.get("code_challenge_method") !== "S256") {
    return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
  }

  // prompt=login (OpenID Connect Core 3.1.2.1): our Android app sends it after a sign-out, so
  // that a browser still signed in does not let the next person on the phone in with one tap.
  const other = (p.get("prompt") ?? "").split(" ").includes("login");
  const user = other ? null : await sessionUser(req, env);
  let requested = requestedScopes(p.get("scope"));
  if (user?.readOnly) requested = requested.filter((sc) => sc === "read");
  const requestToken = await signRequest(env, {
    cid: client.client_id,
    ru: redirectUri,
    cc: challenge,
    sc: client.first_party ? APP_SCOPE : requested.join(" "),
    st: state,
    uid: user?.id,
    sw: other || undefined,
  });
  return consentPage({ client, redirectUri, requestToken, requested, user, other, turnstileKey: turnstileSiteKey(env), google: offerGoogle(req, env), signUp: onAppHost(req, env), emailFlows: emailFlowsEnabled(env) });
}

async function authorizePost(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  // CSRF defence in depth (session cookie is also SameSite=Lax).
  const origin = req.headers.get("Origin");
  if (origin !== originOf(req)) {
    await req.body?.cancel().catch(() => undefined); // discard the unread body (never buffer it)
    return errorPage("Cross-origin submission blocked.");
  }

  // The consent form is urlencoded (no files); read it with the same cap as the rest.
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await readBodyText(req, OAUTH_MAX_BODY_BYTES));
  } catch {
    return errorPage("This request is too large.");
  }
  const authz = await verifyRequest(env, String(form.get("req") ?? ""));
  if (!authz) return errorPage("This authorization request expired. Please start again from your app.");

  const client = await loadClient(env, authz.cid);
  if (!client || !matchRedirectUri(client.redirect_uris, authz.ru)) return errorPage("Client is no longer valid.");

  const issuer = originOf(req);
  if (form.get("decision") !== "approve") {
    return redirectTo(authz.ru, { error: "access_denied", state: authz.st }, issuer);
  }

  let requested = requestedScopes(authz.sc);
  const rerender = async (error: string) =>
    consentPage({
      client,
      redirectUri: authz.ru,
      requestToken: String(form.get("req")),
      requested,
      user: authz.sw ? null : await sessionUser(req, env),
      other: authz.sw,
      email: String(form.get("email") ?? "").slice(0, 254),
      turnstileKey: turnstileSiteKey(env),
      google: offerGoogle(req, env),
      signUp: onAppHost(req, env), emailFlows: emailFlowsEnabled(env),
      error,
    });

  // Identify the user: existing session, or verify submitted credentials.
  let userId: string | null = null;
  // Set when this request signed in with a password: the code is stored only if that
  // password is still current (a change in between cuts it, like the session).
  let verifiedHash: string | null = null;
  // Set when this request came with a session: the code is stored only if that session
  // is still live (sign out everywhere or a password change in between cuts it).
  let sessionId: string | null = null;
  const existing = authz.sw ? null : await sessionUser(req, env);
  if (existing) {
    if (authz.uid && authz.uid !== existing.id) {
      return rerender("Account mismatch with initial request. Please re-authorize.");
    }
    // Signed in from another tab since this form was shown: what was typed is not dropped in silence.
    const typed = String(form.get("email") ?? "").trim().toLowerCase();
    if (!authz.uid && typed && typed !== existing.email.toLowerCase()) {
      return rerender("This browser is signed in to another account now. Continue with it, or use another account.");
    }
    userId = existing.id;
    sessionId = existing.sessionId ?? null;
  } else {
    const email = String(form.get("email") ?? "").trim().toLowerCase().slice(0, 254);
    // The same rules as the app's sign-in (requireString): trimmed, at most 200.
    const password = String(form.get("password") ?? "").trim();
    try {
      await requireTurnstile(env, req, form.get("cf-turnstile-response"), "login");
    } catch (e) {
      return rerender(e instanceof HttpError ? e.message : "Verification failed. Please try again.");
    }
    if (!(await allowLoginAttempt(env, email))) {
      return rerender("Too many sign-in attempts for this email. Wait a minute and try again.");
    }
    const row = email
      ? await env.DB.prepare("SELECT id, password_hash FROM users WHERE email = ?")
          .bind(email)
          .first<{ id: string; password_hash: string }>()
      : null;
    // A login without a password (Google sign-in only) is checked against the dummy hash
    // too, so the answer time does not tell how an address signs in.
    const usable = row !== null && hasUsablePassword(row.password_hash);
    const ok = password.length <= 200 && (await verifyPassword(password, usable ? row.password_hash : DUMMY_PASSWORD_HASH));
    if (!row || !usable || !ok) return rerender("Invalid email or password.");
    userId = row.id;
    verifiedHash = row.password_hash;
    // The session itself is made only once the code is stored (below), so a refusal on
    // the way leaves no signed-in device behind.
  }

  // No new MCP access before the login has accepted the current Terms. Our own apps ask for
  // it themselves, and /api answers them nothing else until then (index.ts TERMS_OPEN).
  if (!client.first_party && (await pendingTerms(env, userId))) {
    return rerender("Open Naykit in the browser and accept the Terms of Service first, then try again.");
  }

  // A cap on connected apps per login (see MAX_GRANTS_PER_USER); reconnecting one already
  // connected is always fine.
  const cap = await maxGrants(env, userId);
  if (!client.first_party && (await connectedApps(env, userId, client.client_id)) >= cap) {
    return rerender(`You have ${cap} apps connected. Disconnect one in Settings > Integrations, then try again.`);
  }

  if (await isReadOnlyUser(env, userId)) requested = requested.filter((sc) => sc === "read");
  // "app" comes only from the client's own row, never from the request or the form.
  const granted: string[] = client.first_party
    ? [APP_SCOPE]
    : form.getAll("scope").map(String).filter((s) => requested.includes(s as Scope));
  if (granted.length === 0) return rerender("Select at least one permission, or press Deny.");

  const code = randomToken("tmc_");
  const codeHash = await sha256Hex(code);
  const stored = await env.DB.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE (? IS NULL OR (SELECT password_hash FROM users WHERE id = ?) = ?)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL))`,
  )
    .bind(
      codeHash,
      client.client_id,
      userId,
      authz.ru,
      authz.cc,
      granted.join(" "),
      new Date(Date.now() + (client.first_party ? NATIVE_CODE_TTL_MS : CODE_TTL_MS)).toISOString(),
      verifiedHash,
      userId,
      verifiedHash,
      sessionId,
      sessionId,
      userId,
    )
    .run();
  if (!stored.meta.changes) {
    return rerender(sessionId ? "Your session has ended. Sign in again." : "Invalid email or password.");
  }
  let cookie: Record<string, string> = {};
  // "Use another account" with a password is for this app only: the browser stays signed in as it was.
  if (verifiedHash && !authz.sw) {
    try {
      cookie = {
        // A browser-session cookie: this page has no "Keep me signed in" box (auth.ts sessionCookie).
        "set-cookie": sessionCookie(
          await createSessionToken(userId, env, { userAgent: req.headers.get("user-agent"), passwordHash: verifiedHash }),
          false,
        ),
      };
    } catch (e) {
      // No session, no code: the password changed meanwhile (401) or the write failed.
      await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").bind(codeHash).run();
      // Only the "password changed meanwhile" refusal reads as a wrong password; an outage
      // stays an error.
      if (e instanceof HttpError && e.status === 401) return rerender("Invalid email or password.");
      throw e;
    }
  }
  if (verifiedHash) {
    // A password sign-in here is a sign-in like the app's: a new device is an alert.
    const signedIn = userId;
    await inBackground(ctx, () => recordSignIn(env, signedIn, req.headers.get("user-agent"), req));
  }
  return redirectTo(authz.ru, { code, state: authz.st }, issuer, cookie);
}

// ---- Token endpoint --------------------------------------------------------

/**
 * `grantedAt`: when the person signed in for this grant (kept across refreshes).
 * `source` names what the grant spends (the code, or the refresh token's row): the new
 * token is written only while that is still there, in one transaction with `consume`, so a
 * disconnect, sign-out everywhere or password change can never land between spending the
 * old credential and writing the new one. Null when the source was already gone.
 */
async function issueTokens(
  env: Env,
  userId: string,
  clientId: string,
  scopes: string,
  grantedAt: string,
  source: { exists: string; binds: unknown[] },
  consume: D1PreparedStatement,
  /** Native apps: the device this grant belongs to, kept across refreshes. */
  device: { grantId: string; name: string | null } | null = null,
): Promise<Response | null> {
  const access = randomToken("tmo_");
  const refresh = randomToken("tmr_");
  const now = new Date().toISOString();
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO oauth_tokens (id, access_hash, refresh_hash, client_id, user_id, scopes, access_expires_at, refresh_expires_at, granted_at, grant_id, device_name)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${source.exists})`,
    ).bind(
      newId(),
      await sha256Hex(access),
      await sha256Hex(refresh),
      clientId,
      userId,
      scopes,
      new Date(Date.now() + ACCESS_TTL_S * 1000).toISOString(),
      new Date(Date.now() + REFRESH_TTL_MS).toISOString(),
      grantedAt,
      device?.grantId ?? null,
      device?.name ?? null,
      ...source.binds,
    ),
    consume,
    // Housekeeping with every grant (indexed, no full scans): expired codes and tokens,
    // and tokens rotated away more than a day ago (a day keeps refresh-reuse detection
    // for a stolen token, while a refresh chain cannot pile up rows for 30 days).
    env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM oauth_tokens WHERE refresh_expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM oauth_tokens WHERE revoked_at IS NOT NULL AND revoked_at < ?").bind(dayAgo),
  ]);
  if (!results[0].meta.changes) return null;
  return oauthJson({
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope: scopes,
  });
}

function base64Url(buf: ArrayBuffer): string {
  let bin = "";
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function token(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const ct = req.headers.get("content-type") ?? "";
  let params: URLSearchParams;
  if (ct.includes("application/json")) {
    try {
      const o = JSON.parse(await readBodyText(req, OAUTH_MAX_BODY_BYTES)) as Record<string, unknown>;
      params = new URLSearchParams(Object.entries(o).map(([k, v]): [string, string] => [k, String(v)]));
    } catch {
      return oauthError("invalid_request", "Malformed JSON");
    }
  } else {
    try {
      params = new URLSearchParams(await readBodyText(req, OAUTH_MAX_BODY_BYTES));
    } catch {
      return oauthError("invalid_request", "Body is too large", 413);
    }
  }
  const now = new Date().toISOString();

  // Cleanup runs after a successful grant only (see issueTokens), so junk POSTs cannot
  // make the database do work.
  void ctx;

  const grant = params.get("grant_type");

  if (grant === "authorization_code") {
    const code = params.get("code") ?? "";
    const verifier = params.get("code_verifier") ?? "";
    if (!code || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      return oauthError("invalid_request", "code and a valid code_verifier are required");
    }
    // Single use: the code is spent in the same transaction that writes the token (see
    // issueTokens); a failed check below spends it too.
    const codeHash = await sha256Hex(code);
    const row = await env.DB.prepare(
      `SELECT client_id, user_id, redirect_uri, code_challenge, scopes, expires_at FROM oauth_codes WHERE code_hash = ?`,
    )
      .bind(codeHash)
      .first<{ client_id: string; user_id: string; redirect_uri: string; code_challenge: string; scopes: string; expires_at: string }>();
    if (!row) return oauthError("invalid_grant", "Invalid or expired code");
    const spend = env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").bind(codeHash);
    const refuse = async (description: string) => {
      await spend.run();
      return oauthError("invalid_grant", description);
    };
    if (row.expires_at < now) return refuse("Invalid or expired code");
    const clientId = params.get("client_id");
    if (clientId !== row.client_id) return refuse("client_id mismatch");
    // Exactly the redirect_uri of the authorization request (RFC 6749 4.1.3), with no
    // loopback-port leeway here. A client with a single registered URI may leave it out at
    // authorize (authorizeGet fills it in), and then at this step too.
    const sentUri = params.get("redirect_uri");
    if (sentUri === null) {
      const client = await loadClient(env, row.client_id);
      if (!client || client.redirect_uris.length !== 1 || client.redirect_uris[0] !== row.redirect_uri) {
        return refuse("redirect_uri is required and must match");
      }
    } else if (sentUri !== row.redirect_uri) {
      return refuse("redirect_uri is required and must match");
    }
    const challenge = base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    if (challenge !== row.code_challenge) return refuse("PKCE verification failed");
    // Again at the exchange (live tokens only: the other pending codes of a burst of
    // approvals would otherwise refuse each other): approvals made at the same moment
    // all passed the consent check.
    const native = row.scopes === APP_SCOPE;
    const cap = await maxGrants(env, row.user_id);
    if (!native && (await connectedApps(env, row.user_id, row.client_id, false)) >= cap) {
      return refuse(`Too many connected apps (max ${cap}); disconnect one first`);
    }
    // The device's name as the app reports it, only to tell devices apart.
    const deviceName = native ? cleanLine(params.get("device_name") ?? "").slice(0, 60) || null : null;
    // An app newly connected (not a re-authorization of one still connected) is a
    // security alert to the login (EMAIL_FLOWS; switchable), after the answer.
    const stillConnected = await env.DB.prepare(
      "SELECT 1 AS hit FROM oauth_tokens WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL AND refresh_expires_at > ? LIMIT 1",
    )
      .bind(row.user_id, row.client_id, now)
      .first();
    const issued = await issueTokens(
      env,
      row.user_id,
      row.client_id,
      row.scopes,
      new Date().toISOString(),
      { exists: "SELECT 1 FROM oauth_codes WHERE code_hash = ?", binds: [codeHash] },
      spend,
      native ? { grantId: newId(), name: deviceName } : null,
    );
    if (!issued) return oauthError("invalid_grant", "Invalid or expired code");
    if (native) await trimDevices(env, row.user_id);
    // Every native sign-in is a new device: always an alert.
    if (native || !stillConnected) {
      await inBackground(ctx, async () => {
        const client = await loadClient(env, row.client_id);
        if (native) return notifyNativeSignIn(env, row.user_id, client?.client_name ?? "A Naykit app", deviceName, req);
        await notifyOAuthGrant(env, row.user_id, client?.client_name ?? null, row.scopes, req);
      });
    }
    return issued;
  }

  if (grant === "refresh_token") {
    const refresh = params.get("refresh_token") ?? "";
    if (!refresh.startsWith("tmr_")) return oauthError("invalid_grant", "Invalid refresh token");
    const row = await env.DB.prepare(
      `SELECT id, client_id, user_id, scopes, refresh_expires_at, revoked_at, COALESCE(granted_at, created_at) AS granted_at,
              grant_id, device_name
         FROM oauth_tokens WHERE refresh_hash = ?`,
    )
      .bind(await sha256Hex(refresh))
      .first<{
        id: string;
        client_id: string;
        user_id: string;
        scopes: string;
        refresh_expires_at: string;
        revoked_at: string | null;
        granted_at: string;
        grant_id: string | null;
        device_name: string | null;
      }>();
    if (!row) return oauthError("invalid_grant", "Invalid refresh token");
    const device = row.grant_id ? { grantId: row.grant_id, name: row.device_name } : null;
    // The token this request spends: the one presented, or its unused successor (below).
    let spentId = row.id;
    const recent = row.revoked_at !== null && Date.now() - Date.parse(row.revoked_at) <= LOST_ANSWER_MS;
    if (row.revoked_at && recent && device && params.get("client_id") === row.client_id) {
      spentId = (await lostSuccessor(env, device.grantId, row.revoked_at)) ?? spentId;
    }
    if (row.revoked_at && spentId === row.id) {
      if (device) {
        // Theft or a broken copy on one device: that device signs in again, others stay.
        await revokeDevice(env, device.grantId, row.user_id);
        return oauthError("invalid_grant", "Refresh token was already used");
      }
      // Reuse of a rotated token: assume theft, kill the whole grant.
      await env.DB.prepare(
        "UPDATE oauth_tokens SET revoked_at = ? WHERE client_id = ? AND user_id = ? AND revoked_at IS NULL",
      )
        .bind(now, row.client_id, row.user_id)
        .run();
      return oauthError("invalid_grant", "Refresh token was already used");
    }
    if (row.refresh_expires_at < now) return oauthError("invalid_grant", "Refresh token expired");
    const clientId = params.get("client_id");
    if (!clientId || clientId !== row.client_id) {
      return oauthError("invalid_grant", "client_id is required and must match");
    }
    // Each refresh writes a token row: 10 a minute per login (a real app refreshes about
    // once an hour), so a refresh loop cannot flood the shared database.
    if (!(await allow(env.AUTH_LIMITER, `refresh:${row.user_id}`))) {
      const r = oauthJson({ error: "temporarily_unavailable", error_description: "Too many refreshes, try again in a minute" }, 429);
      r.headers.set("retry-after", "60");
      return r;
    }
    // Rotation: the new pair is written only while this token is still live, in one
    // transaction with revoking it.
    return (
      (await issueTokens(
        env,
        row.user_id,
        row.client_id,
        row.scopes,
        row.granted_at,
        {
          // A lost answer is replaced only while its token is still unused at this moment.
          exists: `SELECT 1 FROM oauth_tokens WHERE id = ? AND revoked_at IS NULL${spentId === row.id ? "" : " AND last_used_at IS NULL"}`,
          binds: [spentId],
        },
        env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now, spentId),
        device,
      )) ?? oauthError("invalid_grant", "Refresh token was already used")
    );
  }

  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
}

/** Signs one device out: its whole grant and the live socket it holds. */
async function revokeDevice(env: Env, grantId: string, userId: string): Promise<void> {
  await env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), grantId, userId)
    .run();
  await closeLoginSockets(env, userId);
}

/** Signs out the devices beyond MAX_DEVICES (an app in use refreshes hourly, so it stays). */
async function trimDevices(env: Env, userId: string): Promise<void> {
  const cut = await env.DB.prepare(
    `UPDATE oauth_tokens SET revoked_at = ?1
      WHERE user_id = ?2 AND grant_id IS NOT NULL AND revoked_at IS NULL
        AND id NOT IN (SELECT id FROM oauth_tokens
                        WHERE user_id = ?2 AND grant_id IS NOT NULL AND revoked_at IS NULL
                        ORDER BY created_at DESC, rowid DESC LIMIT ?3)`,
  )
    .bind(new Date().toISOString(), userId, MAX_DEVICES)
    .run();
  if (cut.meta.changes) await closeLoginSockets(env, userId);
}

/**
 * A refresh whose answer never arrived (the laptop slept, Wi-Fi dropped) leaves the app
 * with the token it just spent. That is not theft while the new token was never used: its
 * id is returned, to be replaced by another pair. Only for the token spent last in the
 * grant and within LOST_ANSWER_MS (an old copy of a token is reuse); the replaced one counts as spent too, so whoever does hold it is caught as reuse.
 */
async function lostSuccessor(env: Env, grantId: string, spentAt: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT id FROM oauth_tokens
      WHERE grant_id = ?1 AND revoked_at IS NULL AND last_used_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM oauth_tokens x WHERE x.grant_id = ?1 AND x.revoked_at > ?2)`,
  )
    .bind(grantId, spentAt)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/**
 * POST /oauth/revoke { token, client_id } - a native app signing out (RFC 7009). Takes the
 * device's refresh or access token; always 200, so it tells nothing about a token.
 */
async function revoke(req: Request, env: Env): Promise<Response> {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(await readBodyText(req, OAUTH_MAX_BODY_BYTES));
  } catch {
    return oauthError("invalid_request", "Body is too large", 413);
  }
  const hash = await sha256Hex(params.get("token") ?? "");
  const row = await env.DB.prepare(
    `SELECT grant_id, user_id FROM oauth_tokens
      WHERE (refresh_hash = ?1 OR access_hash = ?1) AND client_id = ?2 AND grant_id IS NOT NULL`,
  )
    .bind(hash, params.get("client_id") ?? "")
    .first<{ grant_id: string; user_id: string }>();
  if (row) await revokeDevice(env, row.grant_id, row.user_id);
  return oauthJson({});
}

// ---- Router ----------------------------------------------------------------

/** Handles /.well-known/oauth-* and /oauth/*; other paths fall through to assets. */
export async function handleOAuth(
  req: Request,
  env: Env,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response> {
  const path = url.pathname;
  const isOurs =
    path.startsWith("/oauth/") ||
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource/mcp" ||
    path === "/.well-known/oauth-authorization-server" ||
    path === "/.well-known/oauth-authorization-server/mcp";
  if (!isOurs) return env.ASSETS.fetch(req);

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  if (req.method === "POST") {
    const limiter = (path === "/oauth/authorize" || path === "/oauth/register") ? env.AUTH_LIMITER : env.MCP_LIMITER;
    // The consent form also takes a password: it shares the app login's budget per IP.
    const key = path === "/oauth/authorize" ? `auth:${clientIp(req)}` : `oauth:${path}:${clientIp(req)}`;
    if (!(await allow(limiter, key))) {
      await req.body?.cancel().catch(() => undefined);
      return new Response(JSON.stringify({ error: "rate_limited", error_description: "Too many requests, slow down" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60", ...CORS },
      });
    }
  }

  try {
    if (req.method === "GET") {
      if (path.startsWith("/.well-known/oauth-protected-resource")) return protectedResourceMetadata(req);
      if (path.startsWith("/.well-known/oauth-authorization-server")) return authServerMetadata(req);
      if (path === "/oauth/authorize") return await authorizeGet(req, env);
    }
    if (req.method === "POST") {
      if (path === "/oauth/register") return await register(req, env);
      if (path === "/oauth/token") return await token(req, env, ctx);
      if (path === "/oauth/revoke") return await revoke(req, env);
      if (path === "/oauth/authorize") return await authorizePost(req, env, ctx);
    }
  } catch (e) {
    if (e instanceof HttpError) return oauthError("server_error", e.message, e.status);
    console.error("OAuth error:", e);
    return oauthError("server_error", "Internal server error", 500);
  }
  return oauthError("invalid_request", "Not found", 404);
}
