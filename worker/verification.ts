import type { Env } from "./env.ts";
import type { Identity } from "./auth.ts";
import { emailFlowsEnabled } from "./lib/flags.ts";
import { HttpError } from "./util.ts";

// ---------------------------------------------------------------------------
// The single source of truth for the email-confirmation gate (permissions.ts is
// the one for roles, plan.ts for plans). Only while EMAIL_FLOWS is on: without it
// nobody can confirm an address, so nothing is gated.
//
//   requireVerifiedOwner - adding people and creating/replacing a client link need
//                          the account owner's email confirmed (403 email_unverified)
//   readOnlyUnverified   - VERIFY_GRACE_DAYS after sign-up (counted from
//                          EMAIL_DEADLINE_FROM at the earliest) an account whose owner
//                          has still not confirmed becomes read-only for every login
//                          in it, until the owner confirms
//   restWriteOpen /      - the writes that stay open while read-only, so people can
//   mcpCallOpen            confirm, fix their access or leave (index.ts, mcp/server.ts)
//
// The owner's state comes with the Identity (IDENTITY_COLUMNS), so the gate needs no
// query. Members and viewers are added by a confirmed owner; the gate follows the
// OWNER's address, so confirming it lifts the lock for the whole account at once.
// Read-only never deletes anything: reads, export and deletion keep working.
// Buying Pro (routes/billing.ts) needs a confirmed owner too, with requireVerifiedOwner.
// ---------------------------------------------------------------------------

/** Days after sign-up before an unconfirmed account becomes read-only. */
export const VERIFY_GRACE_DAYS = 14;

/**
 * The deadline counts from this date at the earliest: accounts created before the gate
 * existed get the full VERIFY_GRACE_DAYS from here, not an instant lock.
 */
export const EMAIL_DEADLINE_FROM = "2026-12-12T00:00:00.000Z";

const DAY_MS = 86_400_000;

/** When the account becomes read-only if its owner has not confirmed (ISO). */
export function verifyDeadline(who: Pick<Identity, "ownerEmail">): string {
  const from = Date.parse(EMAIL_DEADLINE_FROM);
  const created = who.ownerEmail.createdAt ? Date.parse(who.ownerEmail.createdAt) : NaN;
  const start = Number.isFinite(created) ? Math.max(created, from) : from;
  return new Date(start + VERIFY_GRACE_DAYS * DAY_MS).toISOString();
}

/** The account owner has not confirmed their address, and confirming is possible. */
export function ownerUnverified(env: Env, who: Pick<Identity, "ownerEmail">): boolean {
  return emailFlowsEnabled(env) && !who.ownerEmail.verified;
}

/** The whole account is read-only until its owner confirms their address. */
export function readOnlyUnverified(env: Env, who: Pick<Identity, "ownerEmail">, now = Date.now()): boolean {
  return ownerUnverified(env, who) && now >= Date.parse(verifyDeadline(who));
}

/** 403 code "email_unverified" unless the account owner has confirmed (`what`: "adding people"). */
export function requireVerifiedOwner(env: Env, who: Pick<Identity, "ownerEmail">, what: string): void {
  if (!ownerUnverified(env, who)) return;
  throw new HttpError(
    403,
    `Confirm your email address before ${what}: open the link we sent you, or use Resend link at the top of the app.`,
    "email_unverified",
  );
}

/** 403 code "email_unverified" while the account is read-only (any write but the open ones). */
export function requireWritable(env: Env, who: Pick<Identity, "ownerEmail" | "role">): void {
  if (!readOnlyUnverified(env, who)) return;
  throw new HttpError(
    403,
    who.role === "owner"
      ? "Your account is read-only until you confirm your email address. Open the link we sent you, or use Resend link at the top of the app."
      : "This account is read-only until its owner confirms their email address. Your data is safe; ask the owner to confirm.",
    "email_unverified",
  );
}

/**
 * REST writes (anything but GET/HEAD) that stay open while the account is read-only,
 * by the path segments after /api. Public routes (logout, verify link, password reset,
 * one-click unsubscribe) are answered before sign-in and never reach the gate.
 */
export function restWriteOpen(method: string, [a, b, c, d]: (string | undefined)[]): boolean {
  if (a === "account" && !d) {
    if (b === "verify-email" && c === "resend" && method === "POST") return true;
    if (!c && method === "POST" && (b === "password" || b === "terms" || b === "onboarding")) return true;
    if (!c && method === "POST" && (b === "delete" || b === "sign-out-everywhere")) return true;
    if (b === "email-prefs" && !c && method === "PATCH") return true;
    if (b === "sessions" && c && method === "DELETE") return true;
  }
  // Taking access away: API keys, connected apps, a public client link, members, the Anthropic key.
  if (a === "api-keys" && b && !c && method === "DELETE") return true;
  if (a === "oauth" && b === "grants" && c && !d && method === "DELETE") return true;
  if (a === "clients" && b && c === "link" && !d && method === "DELETE") return true;
  // Removing a member or viewer (deleteMember still checks requireCan), and a stored
  // third-party secret: access that must be revocable even while locked.
  if (a === "account" && b === "members" && c && !d && method === "DELETE") return true;
  if (a === "settings" && b === "anthropic-key" && !c && method === "DELETE") return true;
  // Disconnecting "Continue with Google" from one's own login (connecting stays locked).
  if (a === "account" && b === "sign-in-methods" && c === "google" && !d && method === "DELETE") return true;
  // A running timer or Pomodoro may be stopped (starting one may not).
  if (a === "tasks" && b && c === "timer" && d === "stop" && method === "POST") return true;
  if (a === "pomodoro" && b === "stop" && !c && method === "POST") return true;
  // A search sent as POST is a read.
  if (a === "tasks" && b === "search" && !c && method === "POST") return true;
  return false;
}

/** MCP write tools that stay open while the account is read-only: stopping what runs. */
export function mcpCallOpen(tool: string, args: Record<string, unknown>): boolean {
  return tool === "stop_timer" || (tool === "pomodoro_action" && args.action === "stop");
}
