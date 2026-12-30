import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside workerd (Miniflare) against a local, per-test-file D1 that
// is built from migrations/, exactly like production.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Test-only bucket for the backup tests (production binds a real EU bucket).
        r2Buckets: ["BACKUPS"],
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(__dirname, "migrations")),
          // Test-only secrets; never the values from .dev.vars or production.
          JWT_SECRET: "test-jwt-secret-not-used-anywhere-else-0123456789",
          SETTINGS_ENCRYPTION_KEY: "test-settings-key-not-used-anywhere-else",
          BACKUP_ENCRYPTION_KEY: "test-backup-key-not-used-anywhere-else-0123",
          // Consent on, as in production once the legal texts are out (test/helpers.ts TERMS).
          TERMS_VERSION: "test-terms-1",
          // The read-only client link (off in production until its legal review).
          CLIENT_LINKS: "1",
          // Colleagues' activity: who is tracking now, People in the report (register item 14).
          TEAM_ACTIVITY: "1",
          // Password reset and email verification (off in production until a provider is set up).
          EMAIL_FLOWS: "1",
          // "Sent" emails stay in memory for the tests (worker/lib/email.ts capturedEmails).
          EMAIL_PROVIDER: "test",
          EMAIL_TEST_CAPTURE: "1",
          // No host split in tests (worker/hosts.ts, blank = off), whatever the production
          // vars say: test/hosts.test.ts passes its own hosts.
          APP_HOST: "",
          SITE_HOST: "",
          // "Continue with Google" on (routes/google.ts); Google's token endpoint is mocked
          // in test/google.test.ts, nothing reaches Google.
          GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
          GOOGLE_CLIENT_SECRET: "test-google-secret-not-used-anywhere-else",
          // Paid Pro on; Paddle's API is mocked in test/billing.test.ts, nothing reaches Paddle.
          BILLING: "1",
          PADDLE_ENV: "sandbox",
          PADDLE_CLIENT_TOKEN: "test_0000000000000000000000000",
          PADDLE_PRICE_MONTH: "pri_0000000000000000000000mnth",
          PADDLE_PRICE_YEAR: "pri_0000000000000000000000year",
          PADDLE_PRICE_TEAM_MONTH: "pri_00000000000000000000teammn",
          PADDLE_PRICE_TEAM_YEAR: "pri_00000000000000000000teamyr",
          PADDLE_API_KEY: "pdl_sdbx_apikey_test_not_used_anywhere_else",
          PADDLE_WEBHOOK_SECRET: "test-paddle-webhook-secret-not-used-anywhere-else",
        },
      },
    })),
  ],
  define: {
    __APP_VERSION__: JSON.stringify("0.0.0-test"),
    // A made-up browser DSN for the error tunnel (test/sentry-tunnel.test.ts); outbound
    // fetch is mocked there, nothing reaches Sentry.
    __BROWSER_SENTRY_DSN__: JSON.stringify("https://0123456789abcdef0123456789abcdef@o1.ingest.de.sentry.io/42"),
  },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
