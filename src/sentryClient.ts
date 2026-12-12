// Loaded only when a DSN is configured (see monitoring.ts). Named imports and an
// explicit integration list let the bundler drop the rest of the SDK.
import {
  breadcrumbsIntegration,
  dedupeIntegration,
  functionToStringIntegration,
  globalHandlersIntegration,
  init,
  linkedErrorsIntegration,
} from "@sentry/react";
import { ApiError } from "./api.ts";

/** Drops the query string and fragment (search text, OAuth codes). */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** No query or fragment, and record ids (UUIDs) in paths replaced by ":id". */
function stripQuery(url: string | undefined): string | undefined {
  if (!url) return url;
  const i = url.search(/[?#]/);
  return (i === -1 ? url : url.slice(0, i)).replace(UUID_RE, ":id");
}

/** Same-origin relay (worker/routes/monitoring.ts): Sentry never sees the visitor's IP. */
const TUNNEL = "/api/monitoring/errors";

export function startSentry(dsn: string): void {
  init({
    dsn,
    tunnel: TUNNEL,
    environment: import.meta.env.MODE,
    release: `task-manager@${__APP_VERSION__}`,
    // No default integrations: among them httpContextIntegration reads the user agent
    // and referrer, cultureContextIntegration the locale and time zone, and
    // browserSessionIntegration sends sessions with the user agent. Only the list below
    // runs; none of it reads navigator, screen or device details.
    defaultIntegrations: false,
    // No "dropped events" reports: only error events leave the browser.
    sendClientReports: false,
    integrations: [
      globalHandlersIntegration(), // uncaught errors and unhandled rejections
      linkedErrorsIntegration(),
      dedupeIntegration(),
      functionToStringIntegration(),
      // Only network and navigation context: no clicks (aria-labels hold task
      // titles) and no DOM. Console output is a separate integration, not added.
      breadcrumbsIntegration({ dom: false, xhr: true, fetch: true, history: true, sentry: false }),
    ],
    // Sentry 11 collects all of this by default; everything off at the source.
    dataCollection: {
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
    },
    tracesSampleRate: 0,
    beforeBreadcrumb(b) {
      if (b.category?.startsWith("ui.") || b.category === "console") return null;
      if (b.data?.url) b.data = { url: stripQuery(String(b.data.url)), method: b.data.method, status_code: b.data.status_code };
      if (b.category === "navigation" && b.data) {
        b.data = { from: stripQuery(b.data.from as string), to: stripQuery(b.data.to as string) };
      }
      return b;
    },
    beforeSend(event, hint) {
      delete event.user;
      // Non-Error throws (e.g. a task object) are serialized here; never send them.
      delete event.extra;
      delete event.server_name;
      delete event.modules;
      // No device, OS, browser, culture or app details; only the trace ids.
      const trace = event.contexts?.trace;
      event.contexts = trace ? { trace } : {};
      // Server error texts can quote an upstream (Anthropic) error body.
      const original = hint.originalException;
      if (original instanceof ApiError && event.exception?.values) {
        for (const v of event.exception.values) v.value = `ApiError ${original.status}`;
      }
      // The page path only: no headers (user agent, referrer), no query or fragment.
      event.request = { url: `${location.origin}${location.pathname}` };
      return event;
    },
  });
}
