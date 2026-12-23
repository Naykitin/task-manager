// The result of "Continue with Google" (worker/routes/google.ts), which comes back as
// ?google_error=<code> or ?google=linked on "/" or "/settings/account". Read once per page
// load and dropped from the address bar, so a reload does not show it again.

import { GOOGLE_ERRORS } from "../shared/googleErrors.ts";

export type GoogleResult = { kind: "error"; message: string } | { kind: "linked" } | null;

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
  return { kind: "error", message: GOOGLE_ERRORS[error ?? ""] ?? GOOGLE_ERRORS.failed };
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
/** Signs in with Google and comes back to an app's request (connect.ts). */
export const googleConnectUrl = (request: string) => `${GOOGLE_START}?return=oauth&req=${encodeURIComponent(request)}`;
