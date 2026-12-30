// Paid Pro: the state of Paddle subscriptions and the clean-up calls to Paddle.
//
// The account a subscription belongs to is decided by one thing only: the id of our own
// billing_checkouts row, which the server put into the transaction's custom_data. An email
// typed into the checkout decides nothing.
//
// Never import hub.ts here: the operator CLI loads routes/accountData.ts, which uses this.
import type { Env } from "../env.ts";
import { HttpError, nowIso } from "../util.ts";
import { reportError } from "./monitoring.ts";
import {
  exactTime,
  paddle,
  paddleConfig,
  PaddleError,
  planOfPrice,
  stateTime,
  type PaddleConfig,
  type PaddleSubscription,
  type PaddleTransaction,
} from "./paddle.ts";

/**
 * Statuses that give Pro. past_due: a renewal failed and Paddle is still retrying (it
 * cancels in the end). worker/plan.ts PLAN_SQL uses the same list.
 */
export const LIVE_SQL = "('active', 'trialing', 'past_due')";

const HOUR_MS = 3_600_000;
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

async function addJob(env: Env, kind: "cancel_refund" | "refunded", subscriptionId: string, transactionId = ""): Promise<void> {
  const now = nowIso();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO billing_jobs (subscription_id, kind, transaction_id, created_at, next_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(subscriptionId, kind, transactionId, now, now)
    .run();
}

/**
 * Stores what Paddle says about a subscription as of `at` (exactTime). Safe to repeat and
 * in any order. Returns the account whose plan may have changed, or null.
 */
export async function applySubscription(
  env: Env,
  cfg: PaddleConfig,
  sub: PaddleSubscription,
  at: string,
): Promise<string | null> {
  const price = sub.items[0]?.price;
  const priceId = price?.id ?? "";
  // Null: a price we no longer sell. Whoever has it keeps the plan they bought.
  const plan = planOfPrice(cfg, priceId);
  const interval = price?.billing_cycle?.interval ?? "";
  const cancelAt = sub.scheduled_change?.action === "cancel" ? sub.scheduled_change.effective_at : null;
  const endsAt = sub.current_billing_period?.ends_at ?? null;
  const now = nowIso();

  // "canceled" is final at Paddle: it always gets in, and nothing older or newer undoes it.
  const update = async () =>
    (
      await env.DB.prepare(
        `UPDATE billing_subscriptions
            SET status = ?2, price_id = ?3, interval = ?4, period_ends_at = COALESCE(?5, period_ends_at), cancel_at = ?6,
                customer_id = CASE WHEN customer_id = ?7 THEN customer_id END, state_at = ?8, checked_at = ?9,
                plan = COALESCE(?10, plan)
          WHERE id = ?1 AND status <> 'canceled' AND (state_at <= ?8 OR ?2 = 'canceled')
      RETURNING account_id`,
      )
        .bind(sub.id, sub.status, priceId, interval, endsAt, cancelAt, sub.customer_id, at, now, plan)
        .first<{ account_id: string }>()
    )?.account_id ?? null;
  const known = async () =>
    (await env.DB.prepare("SELECT 1 FROM billing_subscriptions WHERE id = ?").bind(sub.id).first()) !== null;

  if (await known()) return update();
  // Paused counts too: it can come back and charge.
  const live = sub.status !== "canceled";
  const custom = sub.custom_data ?? {};
  // Another deployment on the same Paddle account sold it.
  if (custom.naykit_site !== cfg.site) return null;
  const checkoutId = typeof custom.naykit_checkout === "string" ? custom.naykit_checkout : "";
  const checkout = await env.DB.prepare("SELECT account_id, customer_id FROM billing_checkouts WHERE id = ?")
    .bind(checkoutId)
    .first<{ account_id: string; customer_id: string }>();
  if (!checkout) {
    if (!live) return null;
    // Paid after (or while) the account was deleted, however long ago: end it and give the
    // money back. A subscription the account already had is not touched: its deletion left a
    // finished job here (deletionTombstones), and addJob ignores the second one. When the
    // account still exists, a person has to look.
    const account = typeof custom.naykit_account === "string" ? custom.naykit_account : null;
    const exists = account !== null && (await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(account).first());
    if (account && !exists) await addJob(env, "cancel_refund", sub.id);
    else reportError(new Error(`billing: subscription ${sub.id} matches no checkout`), "billing");
    return null;
  }
  if (!plan) {
    reportError(new Error(`billing: subscription ${sub.id} has an unknown price`), "billing");
    return null;
  }

  // One statement, so two subscriptions arriving together cannot both get in. One that is
  // already over is stored too: a delayed older "active" event must not bring it to life.
  const added = await env.DB.prepare(
    `INSERT OR IGNORE INTO billing_subscriptions
       (id, account_id, customer_id, status, price_id, interval, period_ends_at, cancel_at, state_at, checked_at, created_at, plan)
     SELECT ?1, u.id, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?12 FROM users u
      WHERE u.id = ?2 AND (?11 = 0 OR NOT EXISTS
        (SELECT 1 FROM billing_subscriptions o WHERE o.account_id = ?2 AND o.status IN ${LIVE_SQL}))`,
  )
    .bind(
      sub.id,
      checkout.account_id,
      // The buyer changed the email in the checkout: that may be someone else's customer
      // record, so this account never gets a signed-in portal link to it.
      sub.customer_id === checkout.customer_id ? sub.customer_id : null,
      sub.status,
      priceId,
      interval,
      endsAt,
      cancelAt,
      at,
      now,
      live ? 1 : 0,
      plan,
    )
    .run();
  if (added.meta.changes > 0) return checkout.account_id;
  // The same subscription came in twice at once.
  if (await known()) return update();
  // The account already has a subscription, or was deleted a moment ago.
  if (live) await addJob(env, "cancel_refund", sub.id);
  return null;
}

/** Asks Paddle for a subscription and stores the answer. */
export async function refreshSubscription(env: Env, cfg: PaddleConfig, id: string): Promise<string | null> {
  const sub = await paddle<PaddleSubscription>(cfg, "GET", `/subscriptions/${id}`);
  return applySubscription(env, cfg, sub, stateTime(sub));
}

/** A webhook event (signature already checked). Returns the account to notify, or null. */
export async function applyEvent(env: Env, cfg: PaddleConfig, event: Record<string, unknown>): Promise<string | null> {
  const type = typeof event.event_type === "string" ? event.event_type : "";
  const at = exactTime(event.occurred_at);
  const data = event.data as Record<string, unknown> | null | undefined;
  if (!at || !data || typeof data.id !== "string") throw new HttpError(400, "Not an event");
  if (type.startsWith("subscription.")) {
    if (typeof data.status !== "string" || !Array.isArray(data.items)) throw new HttpError(400, "Not a subscription");
    const sub = data as unknown as PaddleSubscription;
    return applySubscription(env, cfg, sub, stateTime(sub, at));
  }
  if (type === "adjustment.created" || type === "adjustment.updated") {
    // All the money of a payment went back (a withdrawal, a refund, a chargeback).
    const full = data.type === "full" && data.status === "approved" && (data.action === "refund" || data.action === "chargeback");
    if (!full || typeof data.subscription_id !== "string" || typeof data.transaction_id !== "string") return null;
    // Not looked up here: the refund may arrive before the subscription itself.
    await addJob(env, "refunded", data.subscription_id, data.transaction_id);
  }
  return null;
}

/** Ends a subscription at Paddle now. Fine when it already ended or never existed. */
async function cancelNow(cfg: PaddleConfig, id: string): Promise<PaddleSubscription | null> {
  try {
    const sub = await paddle<PaddleSubscription>(cfg, "GET", `/subscriptions/${id}`);
    if (sub.status === "canceled") return sub;
    return await paddle<PaddleSubscription>(cfg, "POST", `/subscriptions/${id}/cancel`, { effective_from: "immediately" });
  } catch (e) {
    if (e instanceof PaddleError && e.status === 404) return null;
    throw e;
  }
}

/** Pays back every completed payment of a subscription that has no refund yet. */
async function refundAll(cfg: PaddleConfig, id: string): Promise<void> {
  const paid = await paddle<PaddleTransaction[]>(cfg, "GET", `/transactions?subscription_id=${id}&status=paid,completed&per_page=30`);
  if (paid.length === 0) return;
  const back = await paddle<{ transaction_id: string; action: string; status: string }[]>(
    cfg,
    "GET",
    `/adjustments?subscription_id=${id}&action=refund&per_page=50`,
  );
  const refunded = new Set(back.filter((a) => a.status !== "rejected").map((a) => a.transaction_id));
  for (const t of paid) {
    if (refunded.has(t.id)) continue;
    // "paid" is still being processed: the next try gets it.
    if (t.status !== "completed") throw new PaddleError(0, "payment_processing");
    await paddle(cfg, "POST", "/adjustments", {
      action: "refund",
      type: "full",
      transaction_id: t.id,
      reason: "No account for this payment",
    });
  }
}

interface Job {
  id: number;
  subscription_id: string;
  kind: "cancel_refund" | "refunded";
  transaction_id: string;
  attempts: number;
}

/** Runs due jobs. Returns the accounts whose plan may have changed. */
export async function runBillingJobs(env: Env, cfg: PaddleConfig, limit = 5): Promise<string[]> {
  const now = nowIso();
  // Claimed for ten minutes in the same statement, so a webhook and the cron never both refund.
  const { results } = await env.DB.prepare(
    `UPDATE billing_jobs SET attempts = attempts + 1, next_at = ?2
      WHERE id IN (SELECT id FROM billing_jobs WHERE done_at IS NULL AND next_at <= ?1 ORDER BY next_at LIMIT ?3)
  RETURNING id, subscription_id, kind, transaction_id, attempts`,
  )
    .bind(now, later(10 * 60_000), limit)
    .all<Job>();
  const accounts: string[] = [];
  for (const job of results) {
    try {
      let cancel = true;
      if (job.kind === "refunded") {
        // An old payment refunded out of goodwill does not end the period paid since.
        const t = await paddle<PaddleTransaction>(cfg, "GET", `/transactions/${job.transaction_id}`);
        // Another deployment on the same Paddle account looks after its own sales.
        cancel = t.custom_data?.naykit_site === cfg.site && (!t.billing_period || Date.parse(t.billing_period.ends_at) > Date.now());
      }
      if (cancel) {
        const sub = await cancelNow(cfg, job.subscription_id);
        if (job.kind === "cancel_refund" && sub) await refundAll(cfg, job.subscription_id);
        if (job.kind === "refunded" && sub) {
          const account = await applySubscription(env, cfg, sub, stateTime(sub));
          if (account) accounts.push(account);
        }
      }
      await env.DB.prepare("UPDATE billing_jobs SET done_at = ? WHERE id = ?").bind(nowIso(), job.id).run();
    } catch (e) {
      console.error(`billing job ${job.id} failed:`, e instanceof Error ? e.message : "unknown error");
      // Money is involved: a person must hear about a job that keeps failing.
      if (job.attempts >= 3) reportError(new Error(`billing: job ${job.id} (${job.kind}) failed ${job.attempts} times`), "billing");
      await env.DB.prepare("UPDATE billing_jobs SET next_at = ? WHERE id = ?")
        .bind(later(Math.min(job.attempts * 10, 24 * 60) * 60_000), job.id)
        .run();
    }
  }
  return accounts;
}

/**
 * Hourly: due jobs, then subscriptions whose period ended without news (a lost webhook)
 * or that are past due, asked again every six hours at most. Few at a time: the run
 * shares its 50 D1 queries (Workers Free) with the emails.
 */
export async function runBilling(env: Env, limit = 2): Promise<string[]> {
  const cfg = paddleConfig(env);
  if (!cfg) return [];
  const accounts = await runBillingJobs(env, cfg, limit);
  await env.DB.prepare("DELETE FROM billing_jobs WHERE done_at < ?").bind(later(-120 * 24 * HOUR_MS)).run();
  const { results } = await env.DB.prepare(
    `SELECT id FROM billing_subscriptions
      WHERE status <> 'canceled' AND checked_at < ?1 AND (status <> 'active' OR period_ends_at < ?2)
      ORDER BY checked_at LIMIT ?3`,
  )
    .bind(later(-6 * HOUR_MS), later(-HOUR_MS), limit)
    .all<{ id: string }>();
  for (const { id } of results) {
    try {
      const account = await refreshSubscription(env, cfg, id);
      if (account) accounts.push(account);
    } catch (e) {
      reportError(e, "billing");
    }
    // Also when nothing was new.
    await env.DB.prepare("UPDATE billing_subscriptions SET checked_at = ? WHERE id = ?").bind(nowIso(), id).run();
  }
  return accounts;
}

/**
 * Part of the deletion batch, before the subscription rows go: one job per subscription the
 * account ever had. Those already ended get a finished one, so a late event about them can
 * never start a refund of old payments; one that slipped in after cancelForDeletion gets
 * an open one and is cancelled and paid back.
 */
export function deletionTombstones(env: Env, accountId: string, now: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO billing_jobs (subscription_id, kind, created_at, next_at, done_at)
     SELECT id, 'cancel_refund', ?2, ?2, CASE WHEN status = 'canceled' THEN ?2 END
       FROM billing_subscriptions WHERE account_id = ?1`,
  ).bind(accountId, now);
}

/**
 * Before an account is deleted: ends its subscription at Paddle, or refuses. A deleted
 * person must never be charged again.
 */
export async function cancelForDeletion(env: Env, accountId: string): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id FROM billing_subscriptions WHERE account_id = ? AND status <> 'canceled'",
  )
    .bind(accountId)
    .all<{ id: string }>();
  if (results.length === 0) return;
  const cfg = paddleConfig(env);
  try {
    if (!cfg) throw new Error("billing: not configured, but a subscription is live");
    for (const { id } of results) {
      await cancelNow(cfg, id);
      // Final here at once: no late event brings it back, and the deletion knows it is settled.
      await env.DB.prepare("UPDATE billing_subscriptions SET status = 'canceled' WHERE id = ?").bind(id).run();
    }
  } catch (e) {
    reportError(e, "billing");
    throw new HttpError(
      502,
      "We could not cancel your Pro subscription with our payment provider, so nothing was deleted. Please try again in a few minutes.",
      "billing_unavailable",
    );
  }
}
