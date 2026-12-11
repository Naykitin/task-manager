// Error reporting to Sentry, without personal data.
//
// Off unless SENTRY_DSN is set (wrangler secret per environment), so local dev,
// tests and CI never send anything. What may leave the Worker: the error,
// its stack, the route (path only) and the method. Never cookies, auth
// headers, request bodies, query strings, emails, IPs or task content.
import * as Sentry from "@sentry/cloudflare";
import type { Env } from "../env.ts";

declare const __APP_VERSION__: string;

/** Drops the query string (it can carry tokens, codes or search text). */
export function stripQuery(url: string | undefined): string | undefined {
  if (!url) return url;
  const i = url.search(/[?#]/);
  return i === -1 ? url : url.slice(0, i);
}

type SentryEvent = Parameters<NonNullable<Sentry.CloudflareOptions["beforeSend"]>>[0];

/** Removes everything personal from an event before it is sent. Exported for tests. */
export function scrubEvent<E extends SentryEvent>(event: E): E {
  delete event.user;
  delete event.server_name;
  // Non-Error throws are serialized into extra; culture.timezone comes from the
  // visitor's IP location.
  delete event.extra;
  if (event.contexts) delete event.contexts.culture;
  if (event.request) {
    event.request = {
      method: event.request.method,
      url: stripQuery(event.request.url),
    };
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs
      .filter((b) => !b.category?.startsWith("console"))
      .map((b) => ({ ...b, data: b.data?.url ? { url: stripQuery(String(b.data.url)), method: b.data.method, status_code: b.data.status_code } : undefined }));
  }
  return event;
}

/**
 * Sentry 11 collects all of this by default, including bound SQL parameters
 * (emails, task text, hashes) and local variable values in stack frames (a
 * password during login). Everything off at the source; scrubEvent() is the
 * second line.
 */
export const DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 0,
} satisfies NonNullable<Sentry.CloudflareOptions["dataCollection"]>;

export function sentryOptions(env: Env): Sentry.CloudflareOptions | undefined {
  if (!env.SENTRY_DSN) return undefined;
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? "production",
    release: `task-manager@${__APP_VERSION__}`,
    dataCollection: DATA_COLLECTION,
    tracesSampleRate: 0,
    // No sentry-trace/baggage headers on outgoing fetch (e.g. to Anthropic).
    tracePropagationTargets: [],
    beforeSend: (event) => scrubEvent(event),
  };
}

/**
 * Reports an error the app caught itself (and answered with a 500): Sentry
 * only sees uncaught exceptions on its own. No-op when Sentry is off.
 */
export function reportError(error: unknown, where: string): void {
  Sentry.captureException(error, { tags: { where } });
}

/**
 * Reports something the operator must know about that is not an exception (e.g. the
 * daily email cap was reached). The message must be fixed text: no addresses, ids or
 * tokens. No-op when Sentry is off.
 */
export function reportWarning(message: string, where: string): void {
  Sentry.captureMessage(message, { level: "warning", tags: { where } });
}
