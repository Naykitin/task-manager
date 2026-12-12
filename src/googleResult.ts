// The result of "Continue with Google" (worker/routes/google.ts), which comes back as
// ?google_error=<code> or ?google=linked on "/" or "/settings/account". Read once per page
// load and dropped from the address bar, so a reload does not show it again.

export type GoogleResult = { kind: "error"; message: string } | { kind: "linked" } | null;

const MESSAGES: Record<string, string> = {
  cancelled: "Google sign-in was cancelled.",
  expired: "That Google sign-in took too long or was opened twice. Please try again.",
  failed: "Google sign-in did not work this time. Please try again.",
  unverified: "Google has not verified that email address, so it cannot be used to sign in.",
  rate_limited: "Too many sign-in attempts. Wait a minute and try again.",
  linked_other:
    "This account is already connected to a different Google account. Use that one, or sign in with your password.",
  taken: "That Google account is already used to sign in to another Naykit login.",
  link_manually:
    "A Naykit login already uses this email. Sign in with its password, then connect Google in Settings > Account.",
  email_in_team:
    "This address belongs to a login in someone's team: sign in with its password, then connect Google in Settings > Account.",
  signin_required: "Please sign in first, then connect Google from Settings.",
};

function read(): GoogleResult {
  if (typeof location === "undefined") return null;
  const params = new URLSearchParams(location.search);
  const error = params.get("google_error");
  const linked = params.get("google") === "linked";
  if (!error && !linked) return null;
  params.delete("google_error");
  params.delete("google");
  const rest = params.toString();
  history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  if (linked) return { kind: "linked" };
  return { kind: "error", message: MESSAGES[error ?? ""] ?? MESSAGES.failed };
}

let pending: GoogleResult = read();

/** The result once: the first caller gets it, later ones get null. */
export function takeGoogleResult(): GoogleResult {
  const r = pending;
  pending = null;
  return r;
}

/** Starts the Google flow (a top-level navigation: the Worker redirects to Google). */
export const GOOGLE_START = "/api/auth/google/start";
/** The start URL carrying "Keep me signed in" (the Worker accepts exactly remember=1). */
export const googleStartUrl = (remember: boolean) => (remember ? `${GOOGLE_START}?remember=1` : GOOGLE_START);
/** Signs in with Google and comes back to Settings > Account (to confirm a deletion). */
export const GOOGLE_REAUTH = "/api/auth/google/start?return=account";
