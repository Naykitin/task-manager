// Response hardening and CSRF checks shared by every Worker route.
//
// Static assets (the SPA shell, JS, CSS, icons) never reach the Worker; their
// headers come from public/_headers. Keep the two in sync.

const BASE_HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  // API responses are data, never documents: nothing may load or frame them.
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  // As public/_headers, minus the microphone (the OAuth consent page is the only
  // Worker document and needs none). No
  // Cross-Origin-Opener-Policy here: OAuth clients may open consent in a popup and
  // read the result through window.opener, which COOP would cut.
  "permissions-policy": "camera=(), geolocation=(), payment=(), usb=(), microphone=()",
};

/**
 * Adds the security headers to a Worker response. Headers a handler already
 * set win (the OAuth consent page has its own CSP). WebSocket upgrades are
 * returned untouched.
 */
export function withSecurityHeaders(res: Response): Response {
  if (res.status === 101 || res.webSocket) return res;
  const out = new Response(res.body, res); // response headers may be immutable
  for (const [name, value] of Object.entries(BASE_HEADERS)) {
    if (!out.headers.has(name)) out.headers.set(name, value);
  }
  // Account data must not sit in a browser or proxy cache (a shared computer, the back
  // button after sign-out). A handler that wants caching sets its own header.
  if (!out.headers.has("cache-control")) out.headers.set("cache-control", "no-store");
  return out;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * True when a state-changing request comes from another site (CSRF). Browsers
 * send Origin on every cross-origin POST/PUT/PATCH/DELETE, and Sec-Fetch-Site
 * on modern ones. Requests with neither (curl, scripts) are not CSRF: they
 * cannot carry the victim's cookie without the attacker already having it.
 */
export function isCrossSiteWrite(req: Request, url: URL): boolean {
  if (SAFE_METHODS.has(req.method)) return false;
  const origin = req.headers.get("Origin");
  if (origin !== null) return origin !== url.origin; // includes the literal "null"
  const site = req.headers.get("Sec-Fetch-Site");
  return site !== null && site !== "same-origin" && site !== "none";
}

/** The one path that takes cross-site writes: RFC 8058 one-click unsubscribe. */
export const ONE_CLICK_UNSUBSCRIBE_PATH = "/api/email/unsubscribe";

/**
 * True only for POST /api/email/unsubscribe: Gmail, Yahoo and others post to the
 * List-Unsubscribe URL from their own servers or pages (another Origin, no cookie).
 * The route reads no cookie and acts only on the token in the URL or body, so a
 * cross-site post can do nothing a token holder could not; every other path and method
 * stays under isCrossSiteWrite.
 */
export function isOneClickUnsubscribe(req: Request, url: URL): boolean {
  return req.method === "POST" && url.pathname === ONE_CLICK_UNSUBSCRIBE_PATH;
}
