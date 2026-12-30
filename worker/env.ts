import type { UserHub } from "./hub.ts";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Live-sync hub (Durable Object per user); optional so the app degrades gracefully. */
  USER_HUB?: DurableObjectNamespace<UserHub>;
  /** HMAC secret for signing session JWTs. Set via `wrangler secret put JWT_SECRET`. */
  JWT_SECRET: string;
  /**
   * Secret used to encrypt API keys users save in Settings (AES-GCM). Without it
   * keys cannot be stored. Set via `wrangler secret put SETTINGS_ENCRYPTION_KEY`.
   */
  SETTINGS_ENCRYPTION_KEY?: string;
  /**
   * The previous SETTINGS_ENCRYPTION_KEY during a rotation: saved keys made with it still
   * open and are re-encrypted with the current one when next used (lib/secretbox.ts).
   */
  SETTINGS_ENCRYPTION_KEY_PREVIOUS?: string;
  /**
   * Optional comma-separated browser Origins allowed to call /mcp (e.g.
   * "https://claude.ai"). Requests without an Origin header (CLI/server
   * clients) are always allowed once authenticated.
   */
  MCP_ALLOWED_ORIGINS?: string;
  /** Sentry DSN (wrangler secret, per environment). Unset: error reporting is off. */
  SENTRY_DSN?: string;
  /**
   * Current version of the Terms and Privacy Policy (wrangler.jsonc vars, e.g.
   * "2027-01-15"). Unset: consent is off. See worker/lib/terms.ts.
   */
  TERMS_VERSION?: string;
  /** Turnstile widget key (wrangler.jsonc vars, public). Needs TURNSTILE_SECRET too. */
  TURNSTILE_SITE_KEY?: string;
  /** Turnstile secret (wrangler secret). Unset: the bot check is off. See lib/turnstile.ts. */
  TURNSTILE_SECRET?: string;
  /** "production" or "staging" (wrangler.jsonc vars). */
  SENTRY_ENVIRONMENT?: string;
  /** Private EU R2 bucket for the daily D1 backup (worker/lib/backup.ts); optional. */
  BACKUPS?: R2Bucket;
  /**
   * Encrypts every backup (lib/backupCrypto.ts), at least 32 characters. Without it no
   * backup is written. Losing it means the backups cannot be read.
   */
  BACKUP_ENCRYPTION_KEY?: string;
  /**
   * "1" turns on the read-only client link (routes/share.ts). Off in production until
   * its legal review (private/legal-review-register.md item 12); on in staging and tests.
   */
  CLIENT_LINKS?: string;
  /**
   * "1" turns on colleagues' activity: who is tracking now and People in the report
   * (lib/flags.ts). Off in production until its legal review (register item 14).
   */
  TEAM_ACTIVITY?: string;
  /**
   * "1" turns on password reset, email verification (routes/email.ts) and the service
   * emails with their preferences and hourly timer job (lib/notifications.ts). Off in
   * production until an email provider is set up and reviewed; on in staging and tests.
   */
  EMAIL_FLOWS?: string;
  /**
   * "1" (with EMAIL_FLOWS) turns on the getting-started emails: a welcome after the
   * address is confirmed and one follow-up with tips (lib/onboarding.ts). Off in
   * production until their legal review (register item 29); on in staging.
   */
  ONBOARDING_EMAILS?: string;
  /**
   * Who sends the emails (lib/email.ts): "scaleway", "test" (tests only: an in-memory
   * capture) or unset (sending is off: the routes answer the same, nothing is sent).
   */
  EMAIL_PROVIDER?: string;
  /** Sender, e.g. "Naykit <no-reply@naykit.com>" (wrangler vars). */
  EMAIL_FROM?: string;
  /** Optional Reply-To, e.g. "support@naykit.com" (wrangler vars). */
  EMAIL_REPLY_TO?: string;
  /**
   * Where the landing's contact form sends messages (routes/contact.ts). Unset or blank:
   * "hello@naykit.com". Not a plain address (no name, one address): the form is off.
   */
  CONTACT_EMAIL?: string;
  /** The provider's API key (wrangler secret). */
  EMAIL_API_KEY?: string;
  /** Scaleway project id (wrangler vars). */
  EMAIL_PROJECT_ID?: string;
  /**
   * At most this many emails of each kind (reset, verify, service, security, notify, contact) per UTC day leave
   * the Worker (lib/email.ts claimSendSlot); contact at most 100 whatever this says. Whole number; "0" stops all
   * email. Unset or invalid: 250.
   */
  EMAIL_DAILY_LIMIT?: string;
  /** Tests only (vitest.config.ts): "1" lets EMAIL_PROVIDER "test" keep emails in memory. */
  EMAIL_TEST_CAPTURE?: string;
  /**
   * The app's own host, e.g. "app.naykit.com" (wrangler.jsonc vars). Set: pages on any
   * other host (workers.dev) redirect there. Unset: every host serves the app. See hosts.ts.
   */
  APP_HOST?: string;
  /**
   * The public site's host, e.g. "naykit.com": the landing at "/" and /legal/*. Only
   * used together with APP_HOST; set it when the landing and legal texts go public.
   */
  SITE_HOST?: string;
  /**
   * "Continue with Google" (routes/google.ts): the OAuth client id from Google Cloud
   * Console (wrangler.jsonc vars, public). Off unless GOOGLE_CLIENT_SECRET is set too.
   */
  GOOGLE_CLIENT_ID?: string;
  /** The OAuth client secret of GOOGLE_CLIENT_ID (wrangler secret). */
  GOOGLE_CLIENT_SECRET?: string;
  /** "1" keeps every host of this deployment out of search engines (staging). See hosts.ts. */
  NOINDEX?: string;
  /**
   * Google Analytics 4 measurement id (G-...) for the landing on SITE_HOST only. The
   * page loads Google's script only after the visitor accepts analytics cookies
   * (public/landing/analytics.js); unset: no analytics and no banner.
   */
  GA_MEASUREMENT_ID?: string;
  /**
   * "1" puts Pro on sale (routes/billing.ts); needs the PADDLE_* values below. Off in
   * production until the legal review (register item 3). Off with PADDLE_* set: no new
   * purchases, existing subscriptions keep working.
   */
  BILLING?: string;
  /** "sandbox" or "live" (wrangler vars); must match the API key and client token. */
  PADDLE_ENV?: string;
  /** Client-side token for the pay page (wrangler vars, public). */
  PADDLE_CLIENT_TOKEN?: string;
  /** Price ids of Pro and Team (wrangler vars, public). */
  PADDLE_PRICE_MONTH?: string;
  PADDLE_PRICE_YEAR?: string;
  PADDLE_PRICE_TEAM_MONTH?: string;
  PADDLE_PRICE_TEAM_YEAR?: string;
  /** Paddle API key (wrangler secret). */
  PADDLE_API_KEY?: string;
  /** Secret of the webhook destination at Paddle (wrangler secret). */
  PADDLE_WEBHOOK_SECRET?: string;
  /** D1 queries the budget alert job may use per cron run (lib/budgetAlerts.ts queryAllowance). */
  BUDGET_ALERT_QUERIES?: string;
  /** Rate limiting bindings (wrangler.jsonc "ratelimits"); optional. */
  MCP_LIMITER?: RateLimit;
  AUTH_LIMITER?: RateLimit;
}
