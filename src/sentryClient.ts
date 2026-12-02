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
function stripQuery(url: string | undefined): string | undefined {
  if (!url) return url;
  const i = url.search(/[?#]/);
  return i === -1 ? url : url.slice(0, i);
}

export function startSentry(dsn: string): void {
  init({
    dsn,
    environment: import.meta.env.MODE,
    release: `task-manager@${__APP_VERSION__}`,
    defaultIntegrations: false,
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
      // Server error texts can quote an upstream (Anthropic) error body.
      const original = hint.originalException;
      if (original instanceof ApiError && event.exception?.values) {
        for (const v of event.exception.values) v.value = `ApiError ${original.status}`;
      }
      if (event.request) event.request = { url: stripQuery(event.request.url) };
      return event;
    },
  });
}
