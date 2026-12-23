// The way here from the sign-in page of an app (worker/oauth.ts consentPage): somebody who has
// no account yet, or forgot the password.
//
//   /#connect=<request>  sign up (or in), then back to that request
//   /#forgot             ask for a password reset
//
// Only the server's own signed request is carried, never an address to go to; the server
// checks it again and asks for the approval as always.

export interface AuthStart {
  mode: "login" | "register" | "forgot";
  /** The app's request to go back to. */
  request: string | null;
}

export function parseAuthStart(hash: string): AuthStart {
  if (hash === "#forgot") return { mode: "forgot", request: null };
  const request = /^#connect=([\w-]+\.[\w-]+\.[\w-]+)$/.exec(hash)?.[1];
  return request ? { mode: "register", request } : { mode: "login", request: null };
}

export const consentUrl = (request: string) => `/oauth/authorize?req=${encodeURIComponent(request)}`;
