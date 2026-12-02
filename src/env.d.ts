// Build-time values (vite.config.ts `define`, .env files).
interface ImportMetaEnv {
  /** Sentry DSN for the browser; set in .env.production.local / .env.staging.local (gitignored). */
  readonly VITE_SENTRY_DSN?: string;
  readonly MODE: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __APP_VERSION__: string;
