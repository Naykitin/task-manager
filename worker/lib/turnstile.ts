// Cloudflare Turnstile (bot check) on registration, password logins (the app
// and the OAuth sign-in form), password reset requests and the landing's contact
// form (routes/contact.ts).
//
// Off unless both are set: TURNSTILE_SITE_KEY (wrangler.jsonc vars, public)
// and TURNSTILE_SECRET (wrangler secret). The widget is "managed": most people
// never see a puzzle. Tokens are single-use and verified server-side here;
// the client's word is never taken for it.
import type { Env } from "../env.ts";
import { hosts } from "../hosts.ts";
import { HttpError } from "../util.ts";

export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";
const SITEVERIFY = `${TURNSTILE_ORIGIN}/turnstile/v0/siteverify`;
/** Cloudflare's always-pass test secret (local dev): its tokens carry no real hostname. */
const TEST_SECRET = "1x0000000000000000000000000000000AA";

/** The public site key for the widget, or null when the check is off. */
export function turnstileSiteKey(env: Env): string | null {
  return env.TURNSTILE_SECRET && env.TURNSTILE_SITE_KEY ? env.TURNSTILE_SITE_KEY : null;
}

/** The forms with a widget; a token works only for the form it was solved on. */
export type TurnstileAction = "register" | "login" | "reset" | "contact";

interface SiteverifyResult {
  success: boolean;
  hostname?: string;
  action?: string;
  "error-codes"?: string[];
}

/**
 * Throws 400 unless the token is a fresh, valid Turnstile token issued for this
 * hostname and action. No-op when the check is off. A Turnstile outage counts
 * as a failure (fail closed): registrations and logins wait rather than open up.
 */
export async function requireTurnstile(
  env: Env,
  req: Request,
  token: unknown,
  action: TurnstileAction,
): Promise<void> {
  if (!turnstileSiteKey(env)) return;
  const fail = () => new HttpError(400, "Verification failed. Please try again.");
  // Tokens are at most 2048 characters.
  if (typeof token !== "string" || !token || token.length > 2048) throw fail();

  const body = new FormData();
  body.append("secret", env.TURNSTILE_SECRET!);
  body.append("response", token);
  const ip = req.headers.get("cf-connecting-ip");
  if (ip) body.append("remoteip", ip);

  let result: SiteverifyResult;
  try {
    const res = await fetch(SITEVERIFY, { method: "POST", body, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`siteverify ${res.status}`);
    result = (await res.json()) as SiteverifyResult;
  } catch (e) {
    console.error("Turnstile verification unavailable:", e instanceof Error ? e.message : e);
    throw new HttpError(503, "Verification is unavailable right now. Please try again in a minute.");
  }
  if (!result || typeof result !== "object" || result.success !== true) throw fail();
  // The always-pass test secret is for local dev only; anywhere else it would
  // switch the check off, so it is refused there.
  const host = new URL(req.url).hostname;
  if (env.TURNSTILE_SECRET === TEST_SECRET) {
    if (host === "localhost" || host === "127.0.0.1") return;
    console.error("TURNSTILE_SECRET is Cloudflare's test secret outside localhost; refusing sign-ins.");
    throw fail();
  }
  // A token solved on another site with our (public) site key, or for another form.
  // The contact form lives on the landing: its token may also come from SITE_HOST.
  const site = hosts(env).site;
  const hostOk = result.hostname === host || (action === "contact" && !!site && result.hostname === site);
  if (!hostOk || result.action !== action) throw fail();
}
