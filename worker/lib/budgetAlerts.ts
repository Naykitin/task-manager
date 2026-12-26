// Budget alert emails (EMAIL_FLOWS, lib/flags.ts; legal register item 31). The hourly
// cron (scheduled.ts NOTIFY_CRON) tells the account owner when a client's or board's
// budget reaches 80% and when it is used up (100%), so they hear about it even when the
// app is closed. The in-app alert (src/components/Reminders.tsx) stays: it is live, per
// device, and only while the app is open.
//
// Usage: lib/budget.ts budgetStatuses(), the same function the Report, get_report and
// the in-app alert read, called as the owner (every board, private ones too; money
// shown). Monthly budgets count the CALENDAR MONTH IN UTC: the server does not know the
// owner's time zone (the app's report counts from local midnight on the 1st, so the two
// can differ by a few hours at the turn of a month).
//
// Who: the account OWNER only (budgets are about money and rates; members and viewers
// never get these emails, whatever their own switch says). Only while the account's plan
// has "budgets" (plan.ts hasFeature), the owner's address is confirmed, and
// email_prefs.budget_alerts is on (default on, also without a row: a notice about limits
// the owner set themselves; one-click opt-out in each email and in Settings).
//
// Once per budget, threshold and period: clients/boards.budget_alert_80 / _100 hold the
// key the alert was claimed for, "<kind>:<amount>:<period>:<currency>|<period key>"
// (period key "YYYY-MM" in UTC for a monthly budget, "total" otherwise). A new month gives
// a monthly budget a new key; a changed budget (kind, amount, period, or the currency of a
// money budget) gives it a new key too, and the budget PATCH also clears both records
// when the budget really changes (lib/budget.ts resetBudgetAlerts), so a raised budget is
// alerted afresh. A budget that jumps straight past 100% gets only the "used up" email.
//
// Claim before send (like lib/onboarding.ts): one conditional UPDATE per budget and
// threshold, which also re-checks that the budget is still the one counted, so racing
// cron runs or retries never send twice. All budgets of one account that crossed a
// threshold in a run go out in ONE email. A send that never reached the provider (the
// daily cap, the per-address cap, a switched-off flag, or a database error while counting
// it) gives the claims back, so a later run tries again; a provider failure keeps them
// (never twice, at worst never).
//
// Bounded per run by D1 QUERIES, not by budgets: the job runs through a metered copy of
// the database binding and stops when QUERY_ALLOWANCE is spent (the timer and onboarding
// jobs share the invocation and its per-invocation query limit). Every budget of an
// account is counted (no cap of 100 like the report): an account with more budgets than
// fit in what is left of a run is counted a page at a time, in a stable order, and
// continues where it stopped on the next run (users.budget_alerts_offset). Accounts take
// turns: an unfinished pass first, then the oldest finished one
// (users.budget_alerts_checked_at).
//
// Names in the email (a board may be named by a member) are cleaned like display names
// (notifications.ts safePersonName): letters, digits, spaces and . - ' only, and a dot
// before a letter or digit becomes a space, so a name can never be a link or a domain.
//
// Quiet like lib/notifications.ts: never throws out of the job for one account, logs no
// address and no budget name.
import type { BudgetStatus } from "../../shared/types.ts";
import type { Env } from "../env.ts";
import { IDENTITY_COLUMNS, identityFromRow, type IdentityRow } from "../auth.ts";
import { hasFeature } from "../plan.ts";
import { budgetStatuses } from "./budget.ts";
import { Zone } from "./zone.ts";
import type { EmailMessage } from "./email.ts";
import { emailFlowsEnabled } from "./flags.ts";
import { appOrigin, compose, deliver, safePersonName, unsubscribeToken } from "./notifications.ts";

/** The two thresholds, as BudgetStatus.ratio values. */
export const WARN_RATIO = 0.8;
export const USED_UP_RATIO = 1;
/** Owner accounts looked at per run (at most). */
const ACCOUNTS_PER_RUN = 50;
/**
 * D1 queries this job may use per run (a batch counts each statement). Workers Paid allow
 * 1000 per invocation; the rest is left to the timer and getting-started jobs.
 */
export const QUERY_ALLOWANCE = 400;

/**
 * The allowance for this deployment: BUDGET_ALERT_QUERIES when set (D1 allows only 50
 * queries per invocation on Workers Free, so a Free account must set a small value),
 * else QUERY_ALLOWANCE (Workers Paid).
 */
export function queryAllowance(env: { BUDGET_ALERT_QUERIES?: string }): number {
  const n = Number(env.BUDGET_ALERT_QUERIES);
  return Number.isInteger(n) && n > 0 ? Math.min(n, QUERY_ALLOWANCE) : QUERY_ALLOWANCE;
}
/** Queries one account can cost besides its budgets: reading them, the turn, the email. */
const ACCOUNT_QUERIES = 14;
/** Queries one budget can cost: counting it, a claim, a claim given back. */
const BUDGET_QUERIES = 3;

export const SUBJECT_USED_UP = "Naykit budget alert: a budget is used up";
export const SUBJECT_WARN = "Naykit budget alert: a budget reached 80%";

type Level = 80 | 100;

/** "2026-12" for a moment, in UTC. */
export const utcMonth = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/** The key an alert is recorded under: the budget as counted, and its period. */
export function alertKey(s: Pick<BudgetStatus, "kind" | "limit" | "period" | "currency">, now: number): string {
  return `${s.kind}:${s.limit}:${s.period}:${s.currency ?? ""}|${s.period === "month" ? utcMonth(now) : "total"}`;
}

// ---- Text -------------------------------------------------------------------------

/**
 * A client or board name fit for an email: cleaned like a display name (safePersonName),
 * at most 60 characters, so a name typed by a member can never be a link or a domain.
 */
export function cleanName(name: string): string {
  return safePersonName(name, 60) ?? "(no name)";
}

/** Decimal places of a currency (2 for EUR, 0 for JPY), like src/format.ts currencyDigits. */
function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** "520.00 EUR" */
export function moneyText(minor: number, currency: string): string {
  const d = currencyDigits(currency);
  return `${(minor / 10 ** d).toFixed(d)} ${currency}`;
}

/** "8.25 h" */
export function hoursText(seconds: number): string {
  return `${Math.round((seconds / 3600) * 100) / 100} h`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** One line per budget. */
export function budgetLine(s: BudgetStatus, level: Level, now: number): string {
  const what = `${s.scope === "client" ? "Client" : "Board"} "${cleanName(s.name)}"`;
  const pct = Math.round(s.ratio * 100);
  const state = level === 100 ? `used up (${pct}%)` : `${pct}% used`;
  const fmt = (v: number) => (s.kind === "money" ? moneyText(v, s.currency ?? "") : hoursText(v));
  const d = new Date(now);
  const period = s.period === "month" ? `this month (${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()})` : "in total";
  return `- ${what}: ${state}. ${fmt(s.spent)} of ${fmt(s.limit)} ${period}.`;
}

export function alertBody(origin: string, items: { status: BudgetStatus; level: Level }[], now: number): string[] {
  const anyMonthly = items.some((i) => i.status.period === "month");
  return [
    items.length === 1 ? "A budget you set in Naykit has reached a limit:" : "Budgets you set in Naykit have reached a limit:",
    "",
    ...items.map((i) => budgetLine(i.status, i.level, now)),
    "",
    `See all budgets in the report: ${origin}/time/report`,
    "",
    "We email once when a budget reaches 80% and once when it is used up, and again after you change the budget.",
    ...(anyMonthly
      ? ["A monthly budget starts again on the 1st (months are counted in UTC here, so the report in the app may differ by a few hours)."]
      : []),
  ];
}

// ---- Claims -----------------------------------------------------------------------

const TABLE = { client: "clients", board: "boards" } as const;

/**
 * Claims one alert: true when this run may send it. The UPDATE re-checks that the budget
 * is still the one counted (kind, amount, period) and that the threshold was not claimed
 * for this key; a "used up" claim also covers the 80% one.
 */
async function claim(env: Env, accountId: string, s: BudgetStatus, level: Level, key: string): Promise<boolean> {
  const table = TABLE[s.scope];
  const notYet = level === 100 ? "budget_alert_100 IS NOT ?1" : "budget_alert_80 IS NOT ?1 AND budget_alert_100 IS NOT ?1";
  const res = await env.DB.prepare(
    `UPDATE ${table} SET budget_alert_${level} = ?1
      WHERE id = ?2 AND user_id = ?3 AND budget_kind = ?4 AND budget_amount = ?5 AND budget_period = ?6 AND ${notYet}`,
  )
    .bind(key, s.id, accountId, s.kind, s.limit, s.period)
    .run();
  return res.meta.changes > 0;
}

/** Gives a claim back (only while it is still this run's). */
async function release(env: Env, accountId: string, s: BudgetStatus, level: Level, key: string): Promise<void> {
  await env.DB.prepare(`UPDATE ${TABLE[s.scope]} SET budget_alert_${level} = NULL WHERE id = ? AND user_id = ? AND budget_alert_${level} = ?`)
    .bind(s.id, accountId, key)
    .run();
}

// ---- The hourly job ---------------------------------------------------------------

/** Counts the D1 queries made through it (each statement of a batch counts). */
class Meter {
  used = 0;
  wrap(env: Env): Env {
    const meter = this;
    const db = env.DB;
    class Stmt {
      constructor(readonly inner: D1PreparedStatement) {}
      bind(...values: unknown[]) {
        return new Stmt(this.inner.bind(...values));
      }
      first<T>(col?: string): Promise<T | null> {
        meter.used += 1;
        return col === undefined ? this.inner.first<T>() : this.inner.first<T>(col);
      }
      run<T>() {
        meter.used += 1;
        return this.inner.run<T>();
      }
      all<T>() {
        meter.used += 1;
        return this.inner.all<T>();
      }
    }
    const metered = {
      prepare: (sql: string) => new Stmt(db.prepare(sql)),
      batch: (stmts: unknown[]) => {
        meter.used += stmts.length;
        return db.batch(stmts.map((x) => (x instanceof Stmt ? x.inner : (x as D1PreparedStatement))));
      },
    };
    return { ...env, DB: metered as unknown as D1Database };
  }
}

interface OwnerRow extends IdentityRow {
  id: string;
  email: string;
  budgets: number;
  budget_alerts_offset: number;
}

/** Counts one page of an owner's budgets, claims what is due, sends one email. True when it went out. */
async function alertOwner(
  env: Env,
  origin: string,
  owner: OwnerRow,
  page: { offset: number; limit: number },
  now: number,
): Promise<boolean> {
  const who = identityFromRow(owner.id, owner);
  if (who.role !== "owner" || !hasFeature(who, "budgets")) return false;
  const statuses = await budgetStatuses(env, who, null, Zone.UTC, now, page);
  const claimed: { status: BudgetStatus; level: Level; key: string }[] = [];
  for (const s of statuses) {
    if (s.ratio < WARN_RATIO) continue;
    const level: Level = s.ratio >= USED_UP_RATIO ? 100 : 80;
    const key = alertKey(s, now);
    if (await claim(env, who.accountId, s, level, key)) claimed.push({ status: s, level, key });
  }
  if (!claimed.length) return false;
  // Used up first, then the fullest.
  claimed.sort((a, b) => b.level - a.level || b.status.ratio - a.status.ratio);
  let outcome: Awaited<ReturnType<typeof deliver>>;
  try {
    const token = await unsubscribeToken(env, owner.id, "budget_alerts");
    const msg: EmailMessage = compose(
      env,
      origin,
      owner.email,
      claimed[0].level === 100 ? SUBJECT_USED_UP : SUBJECT_WARN,
      alertBody(origin, claimed, now),
      { reason: "budget alerts are on for your Naykit account", unsubscribe: { type: "budget_alerts", token } },
    );
    outcome = await deliver(env, "budget", msg, { topic: "budget" });
  } catch (e) {
    // Nothing reached the provider (deliver itself never throws).
    console.error("budget alert not sent:", e instanceof Error ? e.message : "unknown error");
    outcome = "skipped";
  }
  if (outcome === "capped" || outcome === "skipped") {
    for (const c of claimed) await release(env, who.accountId, c.status, c.level, c.key);
  }
  return outcome === "sent";
}

/**
 * Hourly (scheduled.ts NOTIFY_CRON): budget alert emails to account owners. Returns how
 * many emails went out (one per owner and run at most). Does nothing while EMAIL_FLOWS is
 * off. `allowance`: the D1 queries it may use (tests lower it).
 */
export async function runBudgetAlerts(env: Env, now = Date.now(), allowance = QUERY_ALLOWANCE): Promise<number> {
  if (!emailFlowsEnabled(env)) return 0;
  const origin = appOrigin(env);
  if (!origin) return 0;
  const meter = new Meter();
  const db = meter.wrap(env);
  const { results } = await db.DB.prepare(
    `SELECT id, email, budgets, budget_alerts_offset, account_id, role, viewer_scope, members_see_money, members_see_activity,
            plan, auto_stop_hours, terms_accepted, owner_verified_at, owner_created_at FROM (
       SELECT u.id, u.email, u.budget_alerts_checked_at, u.budget_alerts_offset, ${IDENTITY_COLUMNS},
              (SELECT COUNT(*) FROM clients c WHERE c.user_id = u.id AND c.budget_kind IS NOT NULL)
            + (SELECT COUNT(*) FROM boards b WHERE b.user_id = u.id AND b.budget_kind IS NOT NULL) AS budgets
         FROM users u LEFT JOIN email_prefs p ON p.user_id = u.id
        WHERE u.account_id IS NULL
          AND u.email_verified_at IS NOT NULL
          AND COALESCE(p.budget_alerts, 1) = 1)
      WHERE budgets > 0
      ORDER BY budget_alerts_offset = 0, budget_alerts_checked_at IS NOT NULL, budget_alerts_checked_at, id
      LIMIT ?`,
  )
    .bind(ACCOUNTS_PER_RUN)
    .all<OwnerRow>();

  let sent = 0;
  const nowIso = new Date(now).toISOString();
  for (const owner of results) {
    const left = Math.floor((allowance - meter.used - ACCOUNT_QUERIES) / BUDGET_QUERIES);
    if (left < 1) break;
    // Budgets added or removed since the offset was stored: start over when it is past the end.
    const offset = owner.budget_alerts_offset > 0 && owner.budget_alerts_offset < owner.budgets ? owner.budget_alerts_offset : 0;
    const page = { offset, limit: left };
    const done = offset + left >= owner.budgets;
    try {
      // The turn is recorded first, so one failing account cannot hold up the rest: a
      // finished pass goes to the back of the queue, an unfinished one continues next run.
      await db.DB.prepare(
        done
          ? "UPDATE users SET budget_alerts_checked_at = ?, budget_alerts_offset = 0 WHERE id = ? AND account_id IS NULL"
          : "UPDATE users SET budget_alerts_offset = ? WHERE id = ? AND account_id IS NULL",
      )
        .bind(done ? nowIso : offset + left, owner.id)
        .run();
      if (await alertOwner(db, origin, owner, page, now)) sent += 1;
    } catch (e) {
      console.error("budget alert not sent:", e instanceof Error ? e.message : "unknown error");
    }
  }
  return sent;
}
