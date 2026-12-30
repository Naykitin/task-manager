// Paid Pro through Paddle (lib/paddle.ts, lib/billing.ts). Not set up here: every route is 404.
//
//   GET  /api/billing            the account's subscription and the prices (owner)
//   POST /api/billing/checkout   { plan: "pro" | "team", interval: "month" | "year" } -> { url } of the pay page
//   POST /api/billing/preview    the same body -> what moving a live subscription there costs now
//   POST /api/billing/change     the same body and the `amount` shown -> moves it and charges the card
//   POST /api/billing/portal     -> { url } of Paddle's customer portal, signed in
//   POST /api/billing/refresh    after paying: asks Paddle if the webhook is late
//   POST /api/billing/webhook    Paddle's events: no sign-in, the signature decides
//
// Buying and the portal need the owner in a browser (nativeAuth.ts requireBrowserFor).
// Card data never reaches us: the pay page (payPage.ts) opens Paddle's own checkout.
import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import { hosts } from "../hosts.ts";
import { notifyUser } from "../hub.ts";
import { applyEvent, applySubscription, LIVE_SQL, refreshSubscription, runBillingJobs } from "../lib/billing.ts";
import { reportError } from "../lib/monitoring.ts";
import {
  paddle,
  paddleConfig,
  PaddleError,
  isShownPrice,
  stateTime,
  salesOpen,
  validSignature,
  type PaddlePreview,
  type PaddleSubscription,
  type PaddleConfig,
  type PaddleTransaction,
} from "../lib/paddle.ts";
import { requireCan } from "../permissions.ts";
import { canSwitch, PLAN_PRICES, type Interval, type PaidPlan, type PlanChoice } from "../../shared/plans.ts";
import { allow, tooManyRequests } from "../ratelimit.ts";
import { HttpError, json, newId, nowIso, readBodyText, readJson } from "../util.ts";
import { requireVerifiedOwner } from "../verification.ts";

const WEBHOOK_MAX_BYTES = 256 * 1024;

const unavailable = () =>
  new HttpError(502, "Our payment provider is not answering right now. Please try again in a few minutes.", "billing_unavailable");

/** Paddle's errors stay in our logs; the person gets one plain sentence. */
async function ask<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof PaddleError)) throw e;
    console.error(e.message);
    reportError(e, "billing");
    throw unavailable();
  }
}

export async function webhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const cfg = paddleConfig(env);
  if (!cfg) return json({ error: "Not found" }, { status: 404 });
  const body = await readBodyText(req, WEBHOOK_MAX_BYTES);
  if (!(await validSignature(cfg.webhookSecret, req.headers.get("Paddle-Signature"), body))) {
    return json({ error: "Bad signature" }, { status: 401 });
  }
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(body) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Not JSON");
  }
  const account = await applyEvent(env, cfg, event);
  if (account) notifyUser(env, ctx, account);
  // Paddle waits five seconds for the answer: calls back to it run after.
  ctx.waitUntil(
    runBillingJobs(env, cfg)
      .then((accounts) => accounts.forEach((a) => notifyUser(env, ctx, a)))
      .catch((e) => reportError(e, "billing")),
  );
  return json({ ok: true });
}

export async function billing(
  req: Request,
  env: Env,
  url: URL,
  who: Identity,
  action: string | undefined,
  ctx: ExecutionContext,
): Promise<Response | null> {
  const cfg = paddleConfig(env);
  if (!cfg) return null;
  if (!action && req.method === "GET") {
    requireCan(who, "billing:manage");
    return overview(env, who);
  }
  if (req.method !== "POST" || !["checkout", "preview", "change", "portal", "refresh"].includes(action ?? "")) return null;
  requireCan(who, "billing:manage");
  // Each of these calls Paddle.
  if (!(await allow(env.AUTH_LIMITER, `billing:${who.actorId}`))) return tooManyRequests();
  if (action === "checkout") return checkout(req, env, cfg, url, who);
  if (action === "preview") return preview(req, env, cfg, who);
  if (action === "change") return change(req, env, cfg, who, ctx);
  if (action === "portal") return portal(env, cfg, who);
  return refresh(env, cfg, who, ctx);
}

interface SubscriptionRow {
  id: string;
  customer_id: string | null;
  status: string;
  plan: PaidPlan;
  interval: Interval;
  period_ends_at: string | null;
  cancel_at: string | null;
}

/** The live subscription, else the last one. */
function currentSubscription(env: Env, accountId: string): Promise<SubscriptionRow | null> {
  return env.DB.prepare(
    `SELECT id, customer_id, status, plan, interval, period_ends_at, cancel_at FROM billing_subscriptions
      WHERE account_id = ? ORDER BY status IN ${LIVE_SQL} DESC, created_at DESC LIMIT 1`,
  )
    .bind(accountId)
    .first<SubscriptionRow>();
}

async function overview(env: Env, who: Identity): Promise<Response> {
  const s = await currentSubscription(env, who.accountId);
  return json({
    open: salesOpen(env),
    plan: who.plan,
    prices: PLAN_PRICES,
    subscription: s && {
      status: s.status,
      plan: s.plan,
      interval: s.interval,
      period_ends_at: s.period_ends_at,
      cancel_at: s.cancel_at,
      portal: s.customer_id !== null,
    },
  });
}

/** The Paddle customer of a confirmed address: the existing one, or a new one. */
async function customerFor(cfg: PaddleConfig, email: string): Promise<string> {
  const find = async () => {
    const found = await paddle<{ id: string; email: string }[]>(cfg, "GET", `/customers?email=${encodeURIComponent(email)}`);
    return found.find((c) => c.email.toLowerCase() === email.toLowerCase())?.id;
  };
  const known = await find();
  if (known) return known;
  try {
    return (await paddle<{ id: string }>(cfg, "POST", "/customers", { email })).id;
  } catch (e) {
    // Two clicks at once: the other one made it.
    const now = e instanceof PaddleError && e.status === 409 ? await find() : undefined;
    if (now) return now;
    throw e;
  }
}

async function checkout(req: Request, env: Env, cfg: PaddleConfig, url: URL, who: Identity): Promise<Response> {
  const { plan, interval } = parseChoice(await readJson(req));
  if (!salesOpen(env)) throw new HttpError(403, "Plans are not on sale right now", "billing_closed");
  requireVerifiedOwner(env, who, "buying a plan");
  const live = await env.DB.prepare(
    "SELECT 1 FROM billing_subscriptions WHERE account_id = ? AND status <> 'canceled'",
  )
    .bind(who.accountId)
    .first();
  if (live) throw new HttpError(409, "This account already has a subscription", "already_subscribed");
  const owner = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(who.accountId).first<{ email: string }>();
  if (!owner) throw new HttpError(401, "Not authenticated");

  const id = newId();
  const price = cfg.prices[plan][interval];
  const transaction = await ask(async () => {
    const customer = await customerFor(cfg, owner.email);
    // Before the transaction exists, so no payment can arrive without its row.
    await env.DB.prepare(
      "INSERT INTO billing_checkouts (id, account_id, customer_id, price_id, created_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(id, who.accountId, customer, price, nowIso())
      .run();
    return paddle<PaddleTransaction>(cfg, "POST", "/transactions", {
      items: [{ price_id: price, quantity: 1 }],
      customer_id: customer,
      custom_data: { naykit_checkout: id, naykit_account: who.accountId, naykit_site: cfg.site },
    });
  });
  // What we show and what Paddle charges must be the same number.
  if (!isShownPrice(transaction.items[0]?.price, { plan, interval })) {
    reportError(new Error("billing: the price at Paddle is not the one shown"), "billing");
    throw unavailable();
  }
  await env.DB.prepare("UPDATE billing_checkouts SET transaction_id = ? WHERE id = ?").bind(transaction.id, id).run();
  const { site } = hosts(env);
  return json({ url: `${site ? `https://${site}` : url.origin}/pay?_ptxn=${encodeURIComponent(transaction.id)}` });
}

function parseChoice(body: Record<string, unknown>): PlanChoice {
  const { plan, interval } = body;
  if (plan !== "pro" && plan !== "team") throw new HttpError(400, "plan must be pro or team");
  if (interval !== "month" && interval !== "year") throw new HttpError(400, "interval must be month or year");
  return { plan, interval };
}

/**
 * The live subscription and the price it may move to, or a refusal that says why. Asks
 * Paddle first: our copy may be a webhook behind, and "up" depends on where it stands.
 */
async function switchTarget(env: Env, cfg: PaddleConfig, who: Identity, to: PlanChoice) {
  if (!salesOpen(env)) throw new HttpError(403, "Plans are not on sale right now", "billing_closed");
  const known = await currentSubscription(env, who.accountId);
  if (!known || known.status === "canceled") throw new HttpError(404, "This account has no subscription");
  await ask(() => refreshSubscription(env, cfg, known.id));
  const s = (await currentSubscription(env, who.accountId)) ?? known;
  if (s.status !== "active") {
    throw new HttpError(409, "Your last payment has to go through before the plan can change", "subscription_not_active");
  }
  if (s.cancel_at) throw cancelledFirst();
  if (!canSwitch(s, to)) {
    throw new HttpError(400, "To move to a smaller plan or a shorter period, cancel and choose it when the paid time ends");
  }
  return {
    id: s.id,
    to,
    body: {
      items: [{ price_id: cfg.prices[to.plan][to.interval], quantity: 1 }],
      // The new price now, less what is left of the period already paid.
      proration_billing_mode: "prorated_immediately",
      on_payment_failure: "prevent_change",
    },
  };
}

/** Paddle would take the money and still end the subscription at the scheduled time. */
const cancelledFirst = () =>
  new HttpError(409, "This subscription is cancelled. Keep it first (Manage subscription), then change the plan", "subscription_cancelled");

async function costOf(cfg: PaddleConfig, target: { id: string; to: PlanChoice; body: unknown }): Promise<{ amount: number; next_at: string | null }> {
  const p = await ask(() => paddle<PaddlePreview>(cfg, "PATCH", `/subscriptions/${target.id}/preview`, target.body));
  // What Paddle knows counts: our copy may be a webhook behind.
  if (p.scheduled_change) throw cancelledFirst();
  const r = p.update_summary?.result;
  const amount = Number(r?.amount);
  if (p.status !== "active" || r?.action !== "charge" || r.currency_code !== PLAN_PRICES.currency || !Number.isInteger(amount) || amount <= 0) {
    reportError(new Error(`billing: unexpected preview (${p.status}, ${r?.action})`), "billing");
    throw unavailable();
  }
  // The renewals on screen, too.
  if (!isShownPrice(p.items[0]?.price, target.to)) {
    reportError(new Error("billing: the price at Paddle is not the one shown"), "billing");
    throw unavailable();
  }
  return { amount, next_at: p.next_billed_at };
}

async function preview(req: Request, env: Env, cfg: PaddleConfig, who: Identity): Promise<Response> {
  const to = parseChoice(await readJson(req));
  return json({ ...(await costOf(cfg, await switchTarget(env, cfg, who, to))), currency: PLAN_PRICES.currency });
}

/** How long an unfinished change keeps others out: longer than the payment call can take. */
const CHANGE_LOCK_MS = 3 * 60_000;

const inProgress = () =>
  new HttpError(409, "A plan change is already being paid. Wait a few minutes and look here again before you retry", "change_in_progress");

async function change(req: Request, env: Env, cfg: PaddleConfig, who: Identity, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson(req);
  const to = parseChoice(body);
  if (!Number.isInteger(body.amount)) throw new HttpError(400, "amount is required");
  requireVerifiedOwner(env, who, "changing the plan");
  const s = await currentSubscription(env, who.accountId);
  if (!s) throw new HttpError(404, "This account has no subscription");
  // One change at a time per subscription: two tabs, or a double click, never pay twice.
  const claimed = await env.DB.prepare(
    "UPDATE billing_subscriptions SET change_until = ?1 WHERE id = ?2 AND (change_until IS NULL OR change_until < ?3) RETURNING id",
  )
    .bind(new Date(Date.now() + CHANGE_LOCK_MS).toISOString(), s.id, nowIso())
    .first();
  if (!claimed) throw inProgress();
  let release = true;
  try {
    const target = await switchTarget(env, cfg, who, to);
    // Never more than the person agreed to on screen, not even a cent.
    const { amount } = await costOf(cfg, target);
    if (amount > (body.amount as number)) {
      throw new HttpError(409, "The price has changed a little since you saw it. Please check it again", "amount_changed");
    }
    // From here money may move: the claim stays unless the outcome is known for sure.
    release = false;
    try {
      // Charges the card before it answers: about five seconds.
      const sub = await paddle<PaddleSubscription>(cfg, "PATCH", `/subscriptions/${target.id}`, target.body, 30_000);
      await applySubscription(env, cfg, sub, stateTime(sub));
      release = true;
    } catch (e) {
      if (!(e instanceof PaddleError)) throw e;
      console.error(e.message);
      if (e.status >= 400 && e.status < 500 && /declin/.test(e.code)) {
        // on_payment_failure prevent_change: the plan stays as it was.
        release = true;
        throw new HttpError(402, "The payment did not go through, so your plan stays as it was. Check the card under Manage or cancel and try again", "payment_failed");
      }
      reportError(e, "billing");
      // Anything else says nothing certain about the money: look at what Paddle has now.
      await refreshSubscription(env, cfg, target.id).catch(() => null);
      const now = await currentSubscription(env, who.accountId);
      if (now?.plan !== to.plan || now.interval !== to.interval) {
        // The claim holds: no new attempt until this one has had time to show up.
        throw new HttpError(502, "We did not hear back about the payment. If it went through, your plan updates here by itself: wait a few minutes before trying again", "billing_unknown");
      }
      release = true;
    }
    notifyUser(env, ctx, who.accountId);
    return json({ ok: true });
  } finally {
    if (release) await env.DB.prepare("UPDATE billing_subscriptions SET change_until = NULL WHERE id = ?").bind(s.id).run();
  }
}

async function portal(env: Env, cfg: PaddleConfig, who: Identity): Promise<Response> {
  const s = await currentSubscription(env, who.accountId);
  if (!s) throw new HttpError(404, "This account has no subscription");
  if (!s.customer_id) {
    throw new HttpError(409, "Open the link in Paddle's receipt email to manage this subscription", "portal_by_email");
  }
  const session = await ask(() =>
    paddle<{ urls?: { general?: { overview?: string } } }>(cfg, "POST", `/customers/${s.customer_id}/portal-sessions`, {
      subscription_ids: [s.id],
    }),
  );
  const link = session.urls?.general?.overview;
  if (!link?.startsWith("https://")) throw unavailable();
  return json({ url: link });
}

async function refresh(env: Env, cfg: PaddleConfig, who: Identity, ctx: ExecutionContext): Promise<Response> {
  const last = await env.DB.prepare(
    "SELECT transaction_id FROM billing_checkouts WHERE account_id = ? AND transaction_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
  )
    .bind(who.accountId)
    .first<{ transaction_id: string }>();
  if (last) {
    await ask(async () => {
      const t = await paddle<PaddleTransaction>(cfg, "GET", `/transactions/${last.transaction_id}`);
      const account = t.subscription_id ? await refreshSubscription(env, cfg, t.subscription_id) : null;
      if (account) notifyUser(env, ctx, account);
    });
  }
  return json({ ok: true });
}
