// Browser error reporting to Sentry, without personal data.
//
// Off unless VITE_SENTRY_DSN is set at build time (.env.production.local /
// .env.staging.local, gitignored). Without it the bundler removes the SDK
// entirely; with it the SDK is a separate chunk loaded after the app starts.
//
// Never sent: cookies, the user, query strings, click targets (our aria-labels
// contain task titles), console output, local variables. No tracing or replay.
// The settings live in sentryClient.ts.

export function initMonitoring(): void {
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn) return;
  void import("./sentryClient.ts").then((m) => m.startSentry(dsn));
}
