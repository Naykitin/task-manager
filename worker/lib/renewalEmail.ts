// The email before a yearly plan renews (EMAIL_FLOWS and Paddle set up): the date, the
// exact amount and how to stop it, at least 15 days ahead. That is what our terms promise;
// Paddle sends reminders only where a law asks for them. Always sent, to the owner.
//
// Once per renewal and price: billing_subscriptions.renewal_notice_for holds the date and
// the price it was sent for (a plan change after the email makes a new one due). The amount is read from Paddle at that moment, so it is what the card will be
// charged, and a subscription cancelled a minute ago is left alone.
import type { Env } from "../env.ts";
import { applySubscription } from "./billing.ts";
import { reportError, reportWarning } from "./monitoring.ts";
import { appOrigin, compose, deliver, supportAt } from "./notifications.ts";
import { paddle, paddleConfig, stateTime, type PaddleSubscription } from "./paddle.ts";

const DAY_MS = 86_400_000;
/** Sent from this many days before the renewal: five days of room for retries before the promised 15. */
export const NOTICE_DAYS = 20;
export const RENEWAL_SUBJECT = "Your yearly Naykit plan renews soon";

interface NextRenewal extends PaddleSubscription {
  next_transaction?: { details?: { totals?: { grand_total?: string; currency_code?: string } } } | null;
}

/** "30 December 2027, 14:42 UTC": to the minute, because cancelling is only possible before it. */
const moment = (iso: string) => {
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return `${day}, ${d.toISOString().slice(11, 16)} UTC`;
};

export function renewalBody(env: Env, origin: string, plan: "Pro" | "Team", date: string, amount: string): string[] {
  return [
    `Your yearly Naykit ${plan} plan renews on ${date}. Paddle, our reseller, will then charge ${amount}, tax included, to the payment method you saved, for one more year.`,
    "",
    "If you want to keep the plan, there is nothing to do.",
    "",
    `If you do not want it to renew, cancel before then, better a day early, in Settings > Plan: ${origin}/settings/plan`,
    `The plan then stays on until ${date} and nothing you made is deleted.`,
    "",
    `Questions? Write to Naykit support${supportAt(env)}.`,
  ];
}

/**
 * Hourly (scheduled.ts). Returns how many went out. `limit`: subscriptions per run; one,
 * because the run shares its 50 D1 queries (Workers Free) with the other emails.
 */
export async function runRenewalNotices(env: Env, now = Date.now(), limit = 1): Promise<number> {
  const cfg = paddleConfig(env);
  const origin = appOrigin(env);
  if (!cfg || !origin) return 0;
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.period_ends_at, s.price_id, s.plan, u.email FROM billing_subscriptions s JOIN users u ON u.id = s.account_id
      WHERE s.interval = 'year' AND s.status = 'active' AND s.cancel_at IS NULL
        AND s.period_ends_at > ?1 AND s.period_ends_at <= ?2 AND s.renewal_notice_for IS NOT s.period_ends_at || ' ' || s.price_id
      ORDER BY s.checked_at LIMIT ?3`,
  )
    .bind(new Date(now).toISOString(), new Date(now + NOTICE_DAYS * DAY_MS).toISOString(), limit)
    .all<{ id: string; period_ends_at: string; price_id: string; plan: "pro" | "team"; email: string }>();
  let sent = 0;
  for (const s of results) {
    try {
      // To the back of the queue first: one that keeps failing cannot hold up the others.
      await env.DB.prepare("UPDATE billing_subscriptions SET checked_at = ? WHERE id = ?").bind(new Date(now).toISOString(), s.id).run();
      const at = await paddle<NextRenewal>(cfg, "GET", `/subscriptions/${s.id}?include=next_transaction`);
      const ends = Date.parse(at.current_billing_period?.ends_at ?? "");
      const samePrice = at.items[0]?.price?.id === s.price_id;
      if (at.status !== "active" || at.scheduled_change || !samePrice || ends !== Date.parse(s.period_ends_at)) {
        await applySubscription(env, cfg, at, stateTime(at)); // our copy was behind
        continue;
      }
      const totals = at.next_transaction?.details?.totals;
      if (!/^\d+$/.test(totals?.grand_total ?? "") || totals?.currency_code !== "EUR") throw new Error("billing: no renewal amount");
      const amount = `${(Number(totals.grand_total) / 100).toFixed(2)} EUR`;
      // Claimed before sending, so two runs never send twice; given back when nothing left.
      const claim = await env.DB.prepare(
        `UPDATE billing_subscriptions SET renewal_notice_for = ?1
          WHERE id = ?2 AND period_ends_at || ' ' || price_id = ?1 AND status = 'active' AND cancel_at IS NULL AND renewal_notice_for IS NOT ?1`,
      )
        .bind(`${s.period_ends_at} ${s.price_id}`, s.id)
        .run();
      if (!claim.meta.changes) continue;
      const msg = compose(env, origin, s.email, RENEWAL_SUBJECT, renewalBody(env, origin, s.plan === "team" ? "Team" : "Pro", moment(s.period_ends_at), amount), {
        reason: "your Naykit account has a yearly plan",
        about: "a payment",
      });
      // One attempt a day: a slow provider may have sent what it reported as failed.
      const outcome = await deliver(env, "service", msg, { topic: "renewal", max: 1 });
      if (outcome === "sent") {
        sent += 1;
        continue;
      }
      // Promised in our terms, so a person must hear about it while there is still time.
      reportWarning("a renewal notice was not sent; it is tried again", "billing");
      await env.DB.prepare("UPDATE billing_subscriptions SET renewal_notice_for = NULL WHERE id = ?").bind(s.id).run();
    } catch (e) {
      reportError(e, "billing");
    }
  }
  return sent;
}
