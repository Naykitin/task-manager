// Browser error reporting to Sentry, without personal data.
//
// Off unless VITE_SENTRY_DSN is set at build time (.env.production.local /
// .env.staging.local, gitignored). Without it the bundler removes the SDK
// entirely; with it the SDK is a separate chunk loaded after the app starts.
//
// Never sent: cookies, the user, query strings, click targets (our aria-labels
// contain task titles), console output, local variables, and no device, OS,
// browser, screen, user agent, referrer or locale details. No tracing or replay.
// Reports go to our own Worker (/api/monitoring/errors), which checks them again
// and relays them, so Sentry never sees the visitor's IP. The settings live in
// sentryClient.ts.

export function initMonitoring(): void {
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn) return;
  void import("./sentryClient.ts").then((m) => m.startSentry(dsn));
}
