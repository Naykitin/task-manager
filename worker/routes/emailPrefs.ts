// Email preferences and one-click unsubscribe (lib/notifications.ts).
//
//   GET   /api/account/email-prefs      the signed-in login's own switches (any role)
//   PATCH /api/account/email-prefs      { security_alerts?, timer_running?, timer_hours?,
//                                         onboarding_tips?, budget_alerts? }
//   POST  /api/email/unsubscribe?t=…    RFC 8058 one-click (mail providers post here,
//                                       cross-site, with no cookie)
//   POST  /api/email/unsubscribe        { token } from the /unsubscribe page
//   GET   /api/email/unsubscribe?t=…    changes nothing: sends a browser to the page
//
// Preferences belong to the login (actor), never to the account: an owner cannot read
// or change a member's. REST only: they are per-login account settings like the
// password or the signed-in devices, which MCP does not manage either.
import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import {
  getEmailPrefs,
  readUnsubscribeToken,
  saveEmailPrefs,
  TIMER_HOURS_MAX,
  TIMER_HOURS_MIN,
  unsubscribe,
  UNSUBSCRIBE_TOKEN_RE,
  type EmailPrefs,
} from "../lib/notifications.ts";
import { HttpError, json, readBodyText, readJson } from "../util.ts";
import { allow, tooManyRequests } from "../ratelimit.ts";
import { sha256Hex } from "../apikeys.ts";

/** GET /api/account/email-prefs */
export async function getPrefs(who: Identity, env: Env): Promise<Response> {
  return json({ prefs: await getEmailPrefs(env, who.actorId) });
}

const PREF_KEYS = new Set(["security_alerts", "timer_running", "timer_hours", "onboarding_tips", "budget_alerts"]);

/** PATCH /api/account/email-prefs */
export async function updatePrefs(req: Request, who: Identity, env: Env): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object");
  const keys = Object.keys(body);
  if (keys.length === 0) throw new HttpError(400, "Nothing to update");
  const unknown = keys.find((k) => !PREF_KEYS.has(k));
  if (unknown) throw new HttpError(400, `Unknown setting: ${unknown.slice(0, 40)}`);
  const next: EmailPrefs = await getEmailPrefs(env, who.actorId);
  for (const k of ["security_alerts", "timer_running", "onboarding_tips", "budget_alerts"] as const) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== "boolean") throw new HttpError(400, `${k} must be true or false`);
    next[k] = body[k] as boolean;
  }
  if (body.timer_hours !== undefined) {
    const h = body.timer_hours;
    if (typeof h !== "number" || !Number.isInteger(h) || h < TIMER_HOURS_MIN || h > TIMER_HOURS_MAX) {
      throw new HttpError(400, `timer_hours must be a whole number from ${TIMER_HOURS_MIN} to ${TIMER_HOURS_MAX}`);
    }
    next.timer_hours = h;
  }
  await saveEmailPrefs(env, who.actorId, next);
  return json({ prefs: next });
}

const INVALID = "This unsubscribe link is invalid. You can turn emails off in Settings > Notifications.";

/**
 * POST /api/email/unsubscribe - the token from ?t= (List-Unsubscribe) or the JSON body
 * { token } (the /unsubscribe page). No sign-in, no cookie: the token alone decides,
 * and it can only switch one email type off for one login. Idempotent; 200 without a
 * redirect (RFC 8058). A malformed or forged token gets the same 400 whatever it names.
 */
export async function unsubscribeOneClick(req: Request, url: URL, env: Env): Promise<Response> {
  let token = url.searchParams.get("t");
  // RFC 8058 bodies are "List-Unsubscribe=One-Click" (form-encoded); the page sends JSON.
  const text = await readBodyText(req, 4096).catch(() => "");
  if (!token && text.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as { token?: unknown };
      if (typeof parsed?.token === "string") token = parsed.token;
    } catch {
      /* not JSON: no token */
    }
  }
  if (!token || token.length > 200) throw new HttpError(400, INVALID);
  // Per token (its hash in the key): mail providers share IPs, a token is one person's.
  if (!(await allow(env.AUTH_LIMITER, `unsub-token:${(await sha256Hex(token)).slice(0, 32)}`))) return tooManyRequests();
  const target = await readUnsubscribeToken(env, token);
  if (!target) throw new HttpError(400, INVALID);
  await unsubscribe(env, target.userId, target.type);
  return json({ ok: true, type: target.type });
}

/** GET /api/email/unsubscribe?t=… - a browser that opened the header's link: the page asks first. */
export function unsubscribePage(url: URL): Response {
  const t = url.searchParams.get("t") ?? "";
  const location = UNSUBSCRIBE_TOKEN_RE.test(t) ? `/unsubscribe#${t}` : "/unsubscribe";
  return new Response(null, { status: 303, headers: { location, "referrer-policy": "no-referrer" } });
}
