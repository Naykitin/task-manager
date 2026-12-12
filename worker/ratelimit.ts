import type { Env } from "./env.ts";
import { json } from "./util.ts";

// Rate limiting via Cloudflare's Workers Rate Limiting bindings (see
// wrangler.jsonc "ratelimits"). If a binding is absent (e.g. an older local
// setup) limiting is skipped rather than blocking requests.

export function clientIp(req: Request): string {
  return req.headers.get("cf-connecting-ip") ?? "unknown";
}

/** True if the request is allowed under `limiter` for `key`. Fails open. */
export async function allow(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch (e) {
    // Fails open (a limiter outage must not lock everyone out), but say so: the
    // runtime audit could not tell a failing binding from a lenient one.
    console.error("rate limiter failed:", e instanceof Error ? e.message : "unknown error");
    return true;
  }
}

/**
 * Password guesses per email (10 a minute, AUTH_LIMITER), whatever the IP: a login
 * spread over many addresses still meets a limit. Called after Turnstile, so locking
 * someone else out costs a solved challenge per attempt. The email is hashed in the key.
 */
export async function allowLoginAttempt(env: { AUTH_LIMITER?: RateLimit }, email: string): Promise<boolean> {
  return allowEmailAttempt(env, "login", email);
}

/** AUTH_LIMITER per email address (hashed in the key) under `prefix`, whatever the IP. */
export async function allowEmailAttempt(env: { AUTH_LIMITER?: RateLimit }, prefix: string, email: string): Promise<boolean> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase()));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return allow(env.AUTH_LIMITER, `${prefix}:${hex}`);
}

export function tooManyRequests(): Response {
  return json(
    { error: "Too many requests, slow down" },
    { status: 429, headers: { "retry-after": "60" } },
  );
}

export type { Env };
