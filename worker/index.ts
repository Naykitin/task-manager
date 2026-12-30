import type { Env } from "./env.ts";
import type { Identity } from "./auth.ts";
import { authenticate, requireBrowserFor } from "./nativeAuth.ts";
import { can, requireCan } from "./permissions.ts";
import { error, HttpError, json, readJson } from "./util.ts";
import * as authRoutes from "./routes/auth.ts";
import * as boards from "./routes/boards.ts";
import * as clients from "./routes/clients.ts";
import * as pomodoro from "./routes/pomodoro.ts";
import * as tasks from "./routes/tasks.ts";
import * as timer from "./routes/timer.ts";
import * as timesheet from "./routes/timesheet.ts";
import * as reports from "./routes/reports.ts";
import * as voice from "./routes/voice.ts";
import * as backup from "./routes/backup.ts";
import * as checklist from "./routes/checklist.ts";
import * as settings from "./routes/settings.ts";
import * as account from "./routes/account.ts";
import * as accountData from "./routes/accountData.ts";
import * as members from "./routes/members.ts";
import * as apikeys from "./apikeys.ts";
import * as integrations from "./routes/integrations.ts";
import { allow, clientIp, tooManyRequests } from "./ratelimit.ts";
import { handleMcp } from "./mcp/server.ts";
import { handleOAuth } from "./oauth.ts";
import { notifyUser } from "./hub.ts";
import { liveKinds } from "./lib/liveKinds.ts";
import { isCrossSiteWrite, isOneClickUnsubscribe, ONE_CLICK_UNSUBSCRIBE_PATH, withSecurityHeaders } from "./security.ts";
import { routeByHost } from "./hosts.ts";
import { accountHub } from "./lib/live.ts";
import { termsPendingFor } from "./lib/terms.ts";
import { listPeople } from "./lib/assignee.ts";
import * as links from "./routes/links.ts";
import * as share from "./routes/share.ts";
import * as email from "./routes/email.ts";
import { emailFlowsEnabled } from "./lib/flags.ts";
import * as emailPrefs from "./routes/emailPrefs.ts";
import * as contact from "./routes/contact.ts";
import * as google from "./routes/google.ts";
import * as billing from "./routes/billing.ts";
import { errorTunnel } from "./routes/monitoring.ts";
import { runScheduled } from "./scheduled.ts";
import { assertBoardVisible } from "./db.ts";
import { requireWritable, restWriteOpen } from "./verification.ts";

/** Routes a signed-in login may use before accepting the current Terms. */
const TERMS_OPEN = new Set(["account/terms", "account/export", "account/deletion-summary", "account/delete", "live/", "billing/portal"]);
import * as Sentry from "@sentry/cloudflare";
import { reportError, sentryOptions } from "./lib/monitoring.ts";

export { UserHub } from "./hub.ts";

function isLocalHost(host: string): boolean {
  // Also private LAN addresses (testing the dev server from a phone); production only
  // ever receives the hostnames it is routed for.
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+(\.\d+)?$/.test(host)
  );
}

const handler = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    // Plain HTTP goes to HTTPS (runtime audit 2026-12-13: http:// answered 200). HSTS
    // only works once a browser has seen HTTPS; local dev (localhost) stays on http.
    if (url.protocol === "http:" && !isLocalHost(url.hostname)) {
      const read = req.method === "GET" || req.method === "HEAD";
      // A write over http may carry a key or token in clear text: refuse it instead of
      // a 308 that would quietly keep a misconfigured client working.
      if (!read && isWorkerPath(url.pathname)) {
        return new Response(JSON.stringify({ error: "Use https" }), {
          status: 403,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      url.protocol = "https:";
      return new Response(null, { status: read ? 301 : 308, headers: { location: url.toString(), "cache-control": "no-store" } });
    }
    // Pages and small static files reach the Worker too (run_worker_first), only to
    // pick the host that serves them (hosts.ts); their headers still come from
    // public/_headers. Without APP_HOST they are served as before.
    const api = isWorkerPath(url.pathname);
    const byHost = await routeByHost(req, env, url, api);
    if (byHost) return api ? withSecurityHeaders(byHost) : byHost;
    if (!api) return env.ASSETS.fetch(req);
    return withSecurityHeaders(await handle(req, env, url, ctx));
  },

  /**
   * Cron triggers (wrangler.jsonc "triggers"), dispatched by their schedule string:
   *   BACKUP_CRON  daily D1 backup to R2 (off until the bucket exists; see wrangler.jsonc)
   *   NOTIFY_CRON  hourly service emails (timer still running, getting-started, budget alerts),
   *                only while EMAIL_FLOWS is on
   * Awaited and not caught, so a failure shows as a failed cron run (and can alert)
   * instead of a silent success.
   */
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await runScheduled(controller.cron, env);
  },
} satisfies ExportedHandler<Env>;

// Sentry wraps every handler; without SENTRY_DSN it does nothing.
export default Sentry.withSentry((env: Env) => sentryOptions(env), handler);

function isWorkerPath(path: string): boolean {
  return (
    path.startsWith("/api/") || path === "/mcp" || path.startsWith("/oauth/") || path.startsWith("/.well-known/")
  );
}

async function handle(req: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  // OAuth discovery + authorization server for remote MCP clients.
  if (url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/")) {
    return handleOAuth(req, env, url, ctx);
  }

  // MCP endpoint (Streamable HTTP). Has its own API-key auth + CORS rules.
  if (url.pathname === "/mcp") {
    try {
      return await handleMcp(req, env, ctx);
    } catch (e) {
      console.error("MCP error:", e);
      reportError(e, "mcp");
      return error(500, "Internal server error");
    }
  }

  try {
    return await route(req, env, url, ctx);
  } catch (e) {
    if (e instanceof HttpError) return error(e.status, e.message, e.code);
    console.error("Unhandled error:", e);
    reportError(e, "api");
    return error(500, "Internal server error");
  }
}

/** GET /api/health - 200 when the Worker and D1 answer, 503 otherwise. */
async function health(env: Env): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  try {
    await env.DB.prepare("SELECT 1").first();
    return json({ ok: true, db: "ok" }, { headers });
  } catch (e) {
    console.error("health: D1 check failed", e);
    reportError(e, "health");
    return json({ ok: false, db: "error" }, { status: 503, headers });
  }
}

async function route(
  req: Request,
  env: Env,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response> {
  const method = req.method;
  // Path segments after "/api"
  const seg = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const [a, b, c, d] = seg;

  // One-click unsubscribe (RFC 8058): mail providers post from another site with no
  // cookie, so this one path and method is answered before the CSRF check. The token
  // alone decides (routes/emailPrefs.ts); no session is read. Limited per token inside;
  // per IP only loosely here (Gmail and Yahoo post from shared addresses).
  if (isOneClickUnsubscribe(req, url)) {
    if (!(await allow(env.MCP_LIMITER, `unsub:${clientIp(req)}`))) return tooManyRequests();
    return emailPrefs.unsubscribeOneClick(req, url, env);
  }
  if (url.pathname === ONE_CLICK_UNSUBSCRIBE_PATH && (method === "GET" || method === "HEAD")) {
    return emailPrefs.unsubscribePage(url);
  }

  // CSRF: the session cookie is SameSite=Lax; also refuse any cross-site write,
  // including login/register (login CSRF).
  if (isCrossSiteWrite(req, url)) return error(403, "Cross-origin request blocked");

  // ---- Health check for uptime monitors: no auth, no user data ----
  if (a === "health" && !b && (method === "GET" || method === "HEAD")) {
    return health(env);
  }

  // ---- Browser error reports, relayed to Sentry without the visitor's IP: no sign-in
  // (errors happen before it), same-origin only (above), checks in routes/monitoring.ts. ----
  if (a === "monitoring" && b === "errors" && !c) {
    if (method !== "POST") return json({ error: "Method not allowed" }, { status: 405, headers: { allow: "POST" } });
    return errorTunnel(req, env, ctx);
  }

  // ---- The landing's contact form: no sign-in, no cookie (routes/contact.ts). Also
  // answered on SITE_HOST (hosts.ts SITE_API); 10 a minute per IP (AUTH_LIMITER). ----
  if (a === "contact") {
    if (b === "config" && !c && method === "GET") return contact.contactConfig(env);
    if (!b && method === "POST") {
      if (!(await allow(env.AUTH_LIMITER, `contact:${clientIp(req)}`))) return contact.contactTooManyRequests();
      return contact.submitContact(req, env);
    }
    return json({ error: "Not found" }, { status: 404 });
  }

  // ---- Paddle's webhook: no sign-in, no cookie; the signature decides (routes/billing.ts).
  // No per-IP limit: Paddle retries what is refused, and a bad signature costs one HMAC. ----
  if (a === "billing" && b === "webhook" && !c && method === "POST") return billing.webhook(req, env, ctx);

  // ---- Public client link: no sign-in, no cookie; the token is in the body ----
  if (a === "share" && !b && method === "POST") {
    if (!(await allow(env.MCP_LIMITER, `share:${clientIp(req)}`))) return tooManyRequests();
    return share.viewShare(req, env);
  }

  // ---- Public auth routes ----
  if (a === "auth") {
    if (
      (b === "login" || b === "register") &&
      method === "POST" &&
      !(await allow(env.AUTH_LIMITER, `auth:${clientIp(req)}`))
    ) {
      return tooManyRequests();
    }
    if (b === "register" && method === "POST") return authRoutes.register(req, env, ctx);
    if (b === "login" && method === "POST") return authRoutes.login(req, env, ctx);
    if (b === "logout" && method === "POST") return authRoutes.logout(req, env);
    if (b === "config" && !c && method === "GET") return authRoutes.authConfig(env);
    // "Continue with Google" (routes/google.ts): top-level GET navigations, no JSON. Off
    // (no GOOGLE_CLIENT_ID/SECRET or no EMAIL_FLOWS): 404. The callback has the login
    // limits inside. Connecting to a signed-in login is POST .../sign-in-methods/google/link.
    if (b === "google" && (c === "start" || c === "callback") && !d && method === "GET") {
      if (c === "start") {
        if (!(await allow(env.AUTH_LIMITER, `google-start:${clientIp(req)}`))) return tooManyRequests();
        return google.googleStart(req, env, url);
      }
      return google.googleCallback(req, env, url, ctx);
    }
    // Password reset and email verification (routes/email.ts): no sign-in, per-IP
    // limits here, per-address limits inside. Off: answered like a route that does not exist.
    const resetRoute = b === "password-reset" && (c === "request" || c === "confirm") && !d;
    const verifyRoute = b === "verify-email" && !c;
    if ((resetRoute || verifyRoute) && method === "POST") {
      if (!emailFlowsEnabled(env)) return json({ error: "Not found" }, { status: 404 });
      if (!(await allow(env.AUTH_LIMITER, `${resetRoute ? `pwreset-${c}` : "verify"}:${clientIp(req)}`))) {
        return tooManyRequests();
      }
      if (c === "request") return email.requestPasswordReset(req, env, ctx);
      if (c === "confirm") return email.confirmPasswordReset(req, env, ctx);
      return email.verifyEmail(req, env, ctx);
    }
    if (b === "me" && method === "GET") {
      const { actorId } = await authenticate(req, env, ctx);
      return authRoutes.me(actorId, env);
    }
  }

  // Everything below requires authentication.
  // actorId = who is signed in; accountId = whose data it is (the owner).
  const who = await authenticate(req, env, ctx);

  // Passwords, keys, members and other ways in are not managed with a native app's token.
  requireBrowserFor(who, method, seg);

  // Until this login accepts the current Terms, only accepting, leaving with
  // its data (export, deletion) and live sync are open. The app shows the
  // Terms screen; this stops the API being used around it.
  if (!TERMS_OPEN.has(`${a}/${b ?? ""}`) && termsPendingFor(env, who)) {
    return json({ error: "Accept the Terms of Service to continue", code: "terms_pending" }, { status: 403 });
  }

  // An account whose owner has not confirmed their email in time is read-only for every
  // login in it (verification.ts); the writes that let people confirm or leave stay open.
  if (method !== "GET" && method !== "HEAD" && !restWriteOpen(method, seg)) requireWritable(env, who);

  // Writes per login: 120 a minute (the MCP limiter's budget, under its own key), so
  // one account cannot flood the shared database through the REST API.
  // (POST /api/tasks/search is a read sent as POST to keep the text out of URLs and logs.)
  const isSearch = a === "tasks" && b === "search" && !c;
  if (method !== "GET" && method !== "HEAD" && !isSearch && !(await allow(env.MCP_LIMITER, `write:${who.actorId}`))) {
    return tooManyRequests();
  }
  // Searches have their own budget (each is a scan of the account's tasks).
  if (isSearch && !(await allow(env.MCP_LIMITER, `search:${who.actorId}`))) return tooManyRequests();

  // ---- Live sync socket ----
  if (a === "live" && !b && method === "GET") {
    if (req.headers.get("Upgrade") !== "websocket") return error(426, "Expected a WebSocket");
    const origin = req.headers.get("Origin");
    if (origin && origin !== url.origin) return error(403, "Origin not allowed");
    if (!env.USER_HUB) return error(503, "Live sync is not available");
    // One room per ACCOUNT, so members see each other's changes live. The socket is
    // tagged with the login (header set here, any from the browser replaced) so a
    // change of its access can close it.
    const headers = new Headers(req.headers);
    headers.set("x-actor-id", who.actorId);
    return accountHub(env.USER_HUB, who.accountId).fetch(new Request(req, { headers }));
  }

  const res = await authedRoute(req, env, url, who, [a, b, c, d], ctx);
  // Any successful change tells the user's other devices to refresh (search is a read
  // sent as POST: it changes nothing, and it runs on every keystroke).
  if (method !== "GET" && method !== "HEAD" && !isSearch && res.ok) {
    notifyUser(env, ctx, who.accountId, req.headers.get("x-client-id"), liveKinds(method, [a, b, c]));
  }
  return res;
}

async function authedRoute(
  req: Request,
  env: Env,
  url: URL,
  who: Identity,
  [a, b, c, d]: (string | undefined)[],
  ctx: ExecutionContext,
): Promise<Response> {
  const method = req.method;
  // Shared data (boards, tasks, clients, checklists, voice, backup) is keyed by
  // the account; credentials, timers and Pomodoro belong to the actor.
  const actorId = who.actorId;

  // ---- Paid Pro ----
  if (a === "billing" && !c) {
    const res = await billing.billing(req, env, url, who, b, ctx);
    if (res) return res;
  }

  // ---- Boards ----
  if (a === "boards" && !b) {
    if (method === "GET") return boards.listBoards(who, env);
    if (method === "POST") return boards.createBoard(req, who, env);
  }
  if (a === "boards" && b && c === "columns" && d === "order" && method === "PUT") {
    return boards.reorderColumns(req, b, who, env);
  }
  if (a === "boards" && b && !c) {
    if (method === "GET") return boards.getBoard(b, who, env, actorId);
    if (method === "PATCH") return boards.updateBoard(req, b, who, env);
    if (method === "DELETE") return boards.deleteBoard(b, who, env);
  }

  // ---- Clients ----
  if (a === "clients" && !b) {
    if (method === "GET") return clients.listClients(who, env);
    if (method === "POST") return clients.createClient(req, who, env);
  }
  if (a === "clients" && b && !c) {
    if (method === "PATCH") return clients.updateClient(req, b, who, env);
    if (method === "DELETE") return clients.deleteClient(b, who, env);
  }
  if (a === "clients" && b && c === "link" && !d) {
    if (method === "GET") return share.getClientLink(url, b, who, env);
    if (method === "PUT") return share.putClientLink(req, url, b, who, env);
    if (method === "DELETE") return share.deleteClientLink(b, who, env);
  }
  if (a === "clients" && b && c === "link" && d === "rotate" && method === "POST") {
    return share.rotateClientLink(url, b, who, env);
  }

  // ---- Active timer (the actor's running entry, whatever board it is on) ----
  if (a === "timer" && b === "active" && !c && method === "GET") {
    return timer.getActiveTimer(who, env);
  }
  if (a === "timer" && b === "team" && !c && method === "GET") {
    return timer.getTeamTimers(who, env);
  }

  // ---- Pomodoro ----
  if (a === "pomodoro" && !b && method === "GET") return pomodoro.getPomodoro(who, env);
  if (a === "pomodoro" && b && !c && method === "POST") {
    return pomodoro.pomodoroAction(req, b, who, env);
  }

  // ---- Columns ----
  if (a === "columns" && !b && method === "POST") {
    return boards.createColumn(req, who, env);
  }
  if (a === "columns" && b && !c) {
    if (method === "PATCH") return boards.updateColumn(req, b, who, env);
    if (method === "DELETE") return boards.deleteColumn(b, who, env);
  }

  // ---- API keys (for the MCP endpoint; session-cookie only) ----
  if (a === "api-keys" && !b) {
    if (method === "GET") return apikeys.listApiKeys(actorId, env);
    if (method === "POST") return apikeys.createApiKey(req, who, env, ctx);
  }
  if (a === "api-keys" && b && !c && method === "DELETE") {
    return apikeys.revokeApiKey(b, actorId, env);
  }

  // ---- Integrations UI: connected OAuth apps + MCP activity ----
  if (a === "oauth" && b === "grants" && !c && method === "GET") {
    return integrations.listGrants(actorId, env);
  }
  if (a === "oauth" && b === "grants" && c && !d && method === "DELETE") {
    return integrations.revokeGrant(c, actorId, env);
  }
  if (a === "mcp" && b === "activity" && !c && method === "GET") {
    return integrations.listActivity(url, actorId, env);
  }

  // ---- Tasks ----
  if (a === "tasks" && b === "search" && !c && method === "GET") {
    return tasks.searchTasks(url, who, env);
  }
  // The app sends the search text in the body: a URL query string ends up in request
  // logs (Workers Logs), and the Privacy Policy promises the path only.
  if (a === "tasks" && b === "search" && !c && method === "POST") {
    return tasks.searchTasks(await searchUrl(req), who, env);
  }
  if (a === "tasks" && !b && method === "POST") {
    return tasks.createTask(req, who, env, actorId);
  }
  if (a === "tasks" && b && !c) {
    if (method === "GET") return tasks.getTask(b, who, env, actorId);
    if (method === "PATCH") return tasks.updateTask(req, b, who, env, actorId);
    if (method === "DELETE") return tasks.deleteTask(b, who, env);
  }
  if (a === "tasks" && b && c === "links" && !d && method === "POST") {
    return links.addTaskLink(req, b, who, env);
  }
  if (a === "tasks" && b && c === "links" && !d && method === "DELETE") {
    return links.deleteTaskLink(url, b, who, env);
  }
  if (a === "tasks" && b && c === "move" && method === "PATCH") {
    return tasks.moveTask(req, b, who, env, actorId);
  }
  if (a === "tasks" && b && c === "timer" && d === "start" && method === "POST") {
    return timer.startTimer(b, who, env);
  }
  if (a === "tasks" && b && c === "timer" && d === "stop" && method === "POST") {
    return timer.stopTimer(b, who, env);
  }
  if (a === "tasks" && b && c === "time-entries" && method === "GET") {
    return timer.listTimeEntries(b, who, env);
  }
  if (a === "tasks" && b && c === "time-entries" && method === "POST") {
    return timer.createManualEntry(req, b, who, env);
  }

  // ---- Settings & account ----
  if (a === "settings" && !b) {
    if (method === "GET") return settings.getSettings(who, env);
    if (method === "PATCH") return settings.updateSettings(req, who, env);
  }
  if (a === "settings" && b === "anthropic-key" && !c) {
    if (method === "PUT") return settings.saveAnthropicKey(req, who, env);
    if (method === "DELETE") return settings.deleteAnthropicKey(who, env);
  }
  if (a === "account" && b === "password" && !c && method === "POST") {
    if (!(await allow(env.AUTH_LIMITER, `pwcheck:${actorId}`))) return tooManyRequests(); // shared with account delete: one budget of password guesses
    return account.changePassword(req, actorId, env, who.sessionPersistent === true, ctx);
  }
  if (a === "account" && b === "members" && !c) {
    if (method === "GET") return members.listMembers(who, env);
    if (method === "POST") {
      requireCan(who, "account:manage");
      if (!(await allow(env.AUTH_LIMITER, `members:${actorId}`))) return tooManyRequests();
      return members.createMember(req, who, env, ctx);
    }
  }
  if (a === "account" && b === "members" && c && !d) {
    if (method === "PATCH") return members.updateMember(req, c, who, env, ctx);
    if (method === "DELETE") return members.deleteMember(req, c, who, env, ctx);
  }
  if (a === "account" && b === "profile" && !c && method === "PATCH") {
    return account.updateProfile(req, actorId, env);
  }
  if (a === "account" && b === "people" && !c && method === "GET") {
    // Everyone in the caller's account, for assignee pickers and card initials.
    const boardId = url.searchParams.get("board_id");
    if (boardId) await assertBoardVisible(env, who, boardId);
    return json({ people: await listPeople(env, who, boardId) });
  }
  if (a === "account" && b === "onboarding" && !c && method === "POST") {
    return authRoutes.finishOnboarding(actorId, env);
  }
  if (a === "account" && b === "terms" && !c && method === "POST") {
    return authRoutes.acceptTerms(req, actorId, env);
  }
  if (a === "account" && b === "sign-out-everywhere" && !c && method === "POST") {
    return account.signOutEverywhere(req, actorId, env, who.sessionPersistent === true);
  }
  if (a === "account" && b === "verify-email" && c === "resend" && !d && method === "POST" && emailFlowsEnabled(env)) {
    if (!(await allow(env.AUTH_LIMITER, `verify-resend:${actorId}`))) return tooManyRequests();
    return email.resendVerification(req, who, env);
  }
  // Email preferences of the signed-in login (any role); off with EMAIL_FLOWS.
  if (a === "account" && b === "email-prefs" && !c && emailFlowsEnabled(env)) {
    if (method === "GET") return emailPrefs.getPrefs(who, env);
    if (method === "PATCH") return emailPrefs.updatePrefs(req, who, env);
  }
  // Sign-in methods of the signed-in login (password, Google); routes/google.ts.
  if (a === "account" && b === "sign-in-methods" && !c && method === "GET") return google.listSignInMethods(who, env);
  // Connecting needs the password (or a fresh sign-in) first; it answers the Google URL.
  if (a === "account" && b === "sign-in-methods" && c === "google" && d === "link" && method === "POST") {
    return google.googleLinkStart(req, who, env, url);
  }
  if (a === "account" && b === "sign-in-methods" && c === "google" && !d && method === "DELETE") {
    return google.disconnectGoogle(who, env);
  }
  if (a === "account" && b === "sessions" && !c && method === "GET") return account.listSessions(who, env);
  if (a === "account" && b === "sessions" && c && !d && method === "DELETE") return account.revokeSession(c, who, env);
  if (a === "account" && b === "export" && !c && method === "GET") {
    return accountData.exportAccount(who, env);
  }
  if (a === "account" && b === "deletion-summary" && !c && method === "GET") {
    return accountData.deletionSummary(who, env);
  }
  if (a === "account" && b === "delete" && !c && method === "POST") {
    return accountData.deleteAccount(req, who, env, ctx);
  }

  // ---- Checklist ----
  if (a === "tasks" && b && c === "checklist" && !d) {
    if (method === "POST") return checklist.createItems(req, b, who, env);
  }
  if (a === "tasks" && b && c === "checklist" && d === "order" && method === "PUT") {
    return checklist.reorderItems(req, b, who, env);
  }
  if (a === "checklist" && b && !c) {
    if (method === "PATCH") return checklist.updateItem(req, b, who, env);
    if (method === "DELETE") return checklist.deleteItem(b, who, env);
  }

  // ---- Voice notes ----
  if (a === "voice-notes" && b === "availability" && !c && method === "GET") {
    // Viewers never get the Voice Inbox: report it as unavailable rather than failing.
    if (!can(who, "voice")) return json({ available: false });
    return voice.getVoiceAvailability(env, who.accountId);
  }
  if (a === "voice-notes") requireCan(who, "voice");
  if (a === "voice-notes" && !(await settings.isVoiceEnabled(env, who.accountId))) {
    return json({ error: "Voice Inbox is turned off (Settings > AI & Voice)" }, { status: 404 });
  }
  if (a === "voice-notes" && !b) {
    if (method === "GET") return voice.listVoiceNotes(url, who, env);
    if (method === "POST") return voice.createVoiceNote(req, who, env);
  }
  if (a === "voice-notes" && b && c === "structure" && method === "POST") {
    // Each call spends the owner's Anthropic key: 10 a minute per login.
    if (!(await allow(env.AUTH_LIMITER, `ai:${who.actorId}`))) return tooManyRequests();
    return voice.structureVoiceNote(req, b, who, env);
  }
  if (a === "voice-notes" && b && c === "apply" && method === "POST") {
    return voice.applyVoiceNote(req, b, who, env);
  }
  if (a === "voice-notes" && b && c === "discard" && method === "POST") {
    return voice.discardVoiceNote(b, who, env);
  }

  // ---- Time entry backup (CSV) ----
  if (a === "time-entries" && b === "export" && !c && method === "GET") {
    return backup.exportTimeEntriesCsv(who, env);
  }
  if (a === "time-entries" && b === "import" && !c && method === "POST") {
    // Up to 5,000 rows each: 10 imports a minute per login.
    if (!(await allow(env.AUTH_LIMITER, `import:${actorId}`))) return tooManyRequests();
    return backup.importTimeEntriesCsv(req, who, env, actorId);
  }

  // ---- Time entries (the caller's own in a period; direct edit/delete by id) ----
  if (a === "time-entries" && !b && method === "GET") {
    return timer.listOwnEntries(url, who, env);
  }
  if (a === "time-entries" && b && !c) {
    if (method === "PATCH") return timer.updateTimeEntry(req, b, who, env);
    if (method === "DELETE") return timer.deleteTimeEntry(b, who, env);
  }

  // ---- Timesheet ----
  if (a === "reports" && !b && method === "GET") {
    return reports.getReport(url, who, env);
  }
  if (a === "timesheet" && !b && method === "GET") {
    return timesheet.getTimesheet(url, who, env);
  }
  if (a === "timesheet" && b === "export" && method === "GET") {
    return timesheet.exportTimesheetCsv(url, who, env);
  }

  return json({ error: "Not found" }, { status: 404 });
}

/** POST /api/tasks/search body { q?, assignee?, board_id?, limit? } as the GET query it replaces. */
async function searchUrl(req: Request): Promise<URL> {
  const body = await readJson<unknown>(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object");
  const u = new URL("https://internal.invalid/api/tasks/search");
  for (const k of ["q", "assignee", "board_id", "limit"]) {
    const v = (body as Record<string, unknown>)[k];
    if (typeof v === "string" || typeof v === "number") u.searchParams.set(k, String(v));
  }
  return u;
}
