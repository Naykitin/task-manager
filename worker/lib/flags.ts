import type { Env } from "../env.ts";

// Features that are built but held back from production until their legal review
// (private/legal-review-register.md). Each is on when its variable is "1": staging and
// tests set them (wrangler.jsonc env.staging vars, vitest.config.ts), local dev through
// .dev.vars; production leaves them unset.

/** The read-only client link (routes/share.ts). Register item 12. */
export function clientLinksEnabled(env: Env): boolean {
  return env.CLIENT_LINKS === "1";
}

/**
 * Colleagues' activity (register item 14): who is tracking now (GET /api/timer/team, MCP
 * get_team_timers, the marker on task cards) and the People grouping of the report.
 * The owner's members_see_activity switch still applies on top when it is on.
 */
export function teamActivityEnabled(env: Env): boolean {
  return env.TEAM_ACTIVITY === "1";
}

/**
 * Password reset and email verification (routes/email.ts, lib/email.ts) and the service
 * emails with their preferences (lib/notifications.ts, routes/emailPrefs.ts). Off in
 * production until an email provider is chosen and its legal review is done (a new
 * third-party service that receives users' email addresses).
 */
export function emailFlowsEnabled(env: Env): boolean {
  return env.EMAIL_FLOWS === "1";
}

/**
 * "Continue with Google" (routes/google.ts): on only when both the OAuth client id (vars)
 * and its secret (wrangler secret) are set, and EMAIL_FLOWS is on (a login without a
 * password needs "Forgot password?" to get one, and linking relies on verified emails).
 * Off: its routes answer 404 and the button is hidden.
 */
export function googleEnabled(env: Env): boolean {
  return emailFlowsEnabled(env) && Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
}
