// Sign-in for our own native apps (Windows, Android, iOS, Mac): a Bearer access token of scope "app",
// issued by oauth.ts to built-in clients only (oauth_clients.first_party, migrations/0041).
//
//   /api  takes the session cookie or an "app" token; never an API key or an MCP token
//   /mcp  takes API keys and MCP tokens; never an "app" token (apikeys.ts)
//
// The token acts as the login that signed in: its role, clients and plan are read from the
// database on every request and permissions.ts decides, exactly as for the browser. The app
// calls from native code, not from a web page, so there is no Origin to allow and the CSRF
// and CORS rules stay as they are.
import type { Env } from "./env.ts";
import { sha256Hex } from "./apikeys.ts";
import { IDENTITY_COLUMNS, identityFromRow, requireAuth, type Identity, type IdentityRow } from "./auth.ts";
import { HttpError } from "./util.ts";

/** The scope of a native app's token. Not in ALL_SCOPES: nobody can ask for or pick it. */
export const APP_SCOPE = "app";

/**
 * Who is calling /api. An Authorization header decides alone: a bad token is a 401 even
 * when a valid cookie came along, so a request never runs as a login it did not name.
 */
export async function authenticate(req: Request, env: Env, ctx?: ExecutionContext): Promise<Identity> {
  const header = req.headers.get("Authorization");
  if (header === null) return requireAuth(req, env);
  const token = /^Bearer\s+(tmo_\S+)$/i.exec(header.trim())?.[1];
  const who = token ? await resolveAppToken(token, env, ctx) : null;
  if (!who) throw new HttpError(401, "Not authenticated");
  return who;
}

async function resolveAppToken(token: string, env: Env, ctx?: ExecutionContext): Promise<Identity | null> {
  const now = new Date();
  const row = await env.DB.prepare(
    `SELECT t.id, t.user_id, t.grant_id, t.last_used_at, ${IDENTITY_COLUMNS}
       FROM oauth_tokens t
       JOIN oauth_clients c ON c.client_id = t.client_id AND c.first_party = 1
       JOIN users u ON u.id = t.user_id
      WHERE t.access_hash = ? AND t.scopes = ? AND t.grant_id IS NOT NULL
        AND t.revoked_at IS NULL AND t.access_expires_at > ?`,
  )
    .bind(await sha256Hex(token), APP_SCOPE, now.toISOString())
    .first<{ id: string; user_id: string; grant_id: string; last_used_at: string | null } & IdentityRow>();
  if (!row) return null;

  const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
  if (!row.last_used_at || row.last_used_at < fiveMinAgo) {
    const write = env.DB.prepare("UPDATE oauth_tokens SET last_used_at = ? WHERE id = ?")
      .bind(now.toISOString(), row.id)
      .run()
      .catch(() => undefined);
    // The first use is awaited: oauth.ts re-issues a lost refresh answer only while the
    // new token was never used, so that mark must not arrive late.
    if (ctx && row.last_used_at) ctx.waitUntil(write);
    else await write;
  }
  return { ...identityFromRow(row.user_id, row), nativeGrantId: row.grant_id };
}

/** Writes under /api/account a native app may make; any other one needs the browser. */
const NATIVE_ACCOUNT_WRITES = new Set(["profile", "onboarding", "terms", "verify-email"]);

/**
 * Credentials and access are managed in the browser only: a token taken from a device
 * must not be able to change the password, create keys, add members or switch off the
 * security emails. A client's public link counts too, reading it included: whoever has the
 * URL keeps it after the device is signed out. The app opens the browser on this code.
 * (Who sees money and activity is checked by field, in routes/settings.ts.)
 */
export function requireBrowserFor(who: Identity, method: string, [a, b, c]: (string | undefined)[]): void {
  if (!who.nativeGrantId) return;
  const clientLink = a === "clients" && c === "link";
  if (!clientLink && (method === "GET" || method === "HEAD")) return;
  const blocked =
    clientLink ||
    (a === "account" && !NATIVE_ACCOUNT_WRITES.has(b ?? "")) ||
    a === "api-keys" ||
    a === "oauth" ||
    a === "billing" ||
    (a === "settings" && b === "anthropic-key");
  if (blocked) throw browserRequired();
}

export function browserRequired(): HttpError {
  return new HttpError(403, "Open Naykit in the browser to do this", "browser_required");
}
