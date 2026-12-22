// What a failed "Continue with Google" says, by its code (worker/routes/google.ts
// GoogleError): in the app (src/googleResult.ts) and on the OAuth consent page.
export const GOOGLE_ERRORS: Record<string, string> = {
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
