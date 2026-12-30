// Cron jobs (index.ts scheduled), dispatched by the trigger's schedule string. The
// strings must match wrangler.jsonc "triggers".
import type { Env } from "./env.ts";
import { runBackup } from "./lib/backup.ts";
import { runBilling } from "./lib/billing.ts";
import { queryAllowance, runBudgetAlerts } from "./lib/budgetAlerts.ts";
import { emailFlowsEnabled } from "./lib/flags.ts";
import { runTimerReminders } from "./lib/notifications.ts";
import { runOnboardingEmails } from "./lib/onboarding.ts";
import { runRenewalNotices } from "./lib/renewalEmail.ts";

/** The backup's schedule (03:17 UTC); keep it equal to the string in wrangler.jsonc. */
export const BACKUP_CRON = "17 3 * * *";
/** The service emails' schedule (minute 7 of every hour); the same in wrangler.jsonc. */
export const NOTIFY_CRON = "7 * * * *";

/** What a cron run does, by its schedule string (exported for tests). */
export async function runScheduled(cron: string, env: Env, now = Date.now()): Promise<void> {
  if (cron === BACKUP_CRON) {
    const r = await runBackup(env);
    console.log(`backup ok: ${r.key}, ${r.tables} tables, ${r.rows} rows, ${r.deleted.length} expired removed`);
    return;
  }
  if (cron === NOTIFY_CRON) {
    if (!emailFlowsEnabled(env)) return;
    // Paid Pro first (lib/billing.ts): open refunds and cancellations, missed webhooks.
    // Its failure must not stop the emails below, nor go unseen.
    const billing = await runBilling(env).then(() => null, (e: unknown) => e ?? new Error("billing job failed"));
    // The same for the notices before a yearly plan renews (lib/renewalEmail.ts).
    const renewal = await runRenewalNotices(env, now).then(
      (n) => {
        if (n) console.log(`renewal notices: ${n} sent`);
        return null;
      },
      (e: unknown) => e ?? new Error("renewal notices failed"),
    );
    const sent = await runTimerReminders(env, now);
    if (sent) console.log(`timer reminders: ${sent} sent`);
    // Getting-started emails (lib/onboarding.ts): only with ONBOARDING_EMAILS on too.
    const onboarding = await runOnboardingEmails(env, now);
    if (onboarding.welcome || onboarding.followUp) {
      console.log(`getting-started emails: ${onboarding.welcome} welcome, ${onboarding.followUp} follow-up sent`);
    }
    // Budget alerts to account owners (lib/budgetAlerts.ts): a budget at 80% or used up.
    const budgets = await runBudgetAlerts(env, now, queryAllowance(env));
    if (budgets) console.log(`budget alerts: ${budgets} sent`);
    if (billing) throw billing;
    if (renewal) throw renewal;
    return;
  }
  console.warn(`scheduled: no job for cron "${cron}"`);
}
