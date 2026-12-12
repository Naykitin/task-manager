// Consent to the Terms and Privacy Policy (proof of who accepted which version, when).
//
// The current version is the TERMS_VERSION var (wrangler.jsonc, e.g. "2027-01-15").
// Unset: consent is off (no checkbox, nothing recorded), which is the state
// until the legal texts are published. Set or changed: registration requires
// it, and every login that has not accepted that version is asked once
// (User.terms_pending) and recorded through POST /api/account/terms.
import type { Env } from "../env.ts";
import { HttpError, nowIso } from "../util.ts";

export function currentTermsVersion(env: Env): string | null {
  const v = env.TERMS_VERSION?.trim();
  return v ? v : null;
}

/**
 * Checks the version the person saw and ticked. Throws 400 without consent and
 * 409 when the terms changed while the page was open (they saw an older text).
 * Returns the version to record, or null when consent is off.
 */
export function requireTermsConsent(env: Env, accepted: unknown): string | null {
  const current = currentTermsVersion(env);
  if (!current) return null;
  if (typeof accepted !== "string" || !accepted) {
    throw new HttpError(400, "Please accept the Terms and the Privacy Policy");
  }
  if (accepted !== current) {
    throw new HttpError(409, "The Terms were updated. Reload the page and review them again.");
  }
  return current;
}

export function recordAcceptance(env: Env, userId: string, version: string): D1PreparedStatement {
  return env.DB.prepare(
    "INSERT OR IGNORE INTO terms_acceptances (user_id, version, accepted_at) VALUES (?, ?, ?)",
  ).bind(userId, version, nowIso());
}

/** The version this login still has to accept, or null. */
export async function pendingTerms(env: Env, userId: string): Promise<string | null> {
  const current = currentTermsVersion(env);
  if (!current) return null;
  const row = await env.DB.prepare("SELECT 1 FROM terms_acceptances WHERE user_id = ? AND version = ?")
    .bind(userId, current)
    .first();
  return row ? null : current;
}

/**
 * The same answer as pendingTerms() for a login whose Identity is already loaded:
 * IDENTITY_COLUMNS carries the versions it accepted, so the per-request gate needs no query.
 */
export function termsPendingFor(env: Env, who: { termsAccepted: readonly string[] }): string | null {
  const current = currentTermsVersion(env);
  if (!current) return null;
  return who.termsAccepted.includes(current) ? null : current;
}
