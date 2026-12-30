// Paid Pro through Paddle (lib/paddle.ts, lib/billing.ts). Not set up here: every route is 404.
//
//   GET  /api/billing            the account's subscription and the prices (owner)
//   POST /api/billing/checkout   { interval: "month" | "year" } -> { url } of the pay page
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
import { applyEvent, LIVE_SQL, refreshSubscription, runBillingJobs } from "../lib/billing.ts";
import { reportError } from "../lib/monitoring.ts";
import {
  paddle,
  paddleConfig,
  PaddleError,
  PRO_PRICE,
  salesOpen,
  validSignature,
  type Interval,
  type PaddleConfig,
  type PaddleTransaction,
} from "../lib/paddle.ts";
import { requireCan } from "../permissions.ts";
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
  if (req.method !== "POST" || !["checkout", "portal", "refresh"].includes(action ?? "")) return null;
  requireCan(who, "billing:manage");
  // Each of these calls Paddle.
  if (!(await allow(env.AUTH_LIMITER, `billing:${who.actorId}`))) return tooManyRequests();
  if (action === "checkout") return checkout(req, env, cfg, url, who);
  if (action === "portal") return portal(env, cfg, who);
  return refresh(env, cfg, who, ctx);
}

interface SubscriptionRow {
  id: string;
  customer_id: string | null;
  status: string;
  interval: string;
  period_ends_at: string | null;
  cancel_at: string | null;
}

/** The live subscription, else the last one. */
function currentSubscription(env: Env, accountId: string): Promise<SubscriptionRow | null> {
  return env.DB.prepare(
    `SELECT id, customer_id, status, interval, period_ends_at, cancel_at FROM billing_subscriptions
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
    prices: PRO_PRICE,
    subscription: s && {
      status: s.status,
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
  const { interval } = await readJson<{ interval?: unknown }>(req);
  if (interval !== "month" && interval !== "year") throw new HttpError(400, "interval must be month or year");
  if (!salesOpen(env)) throw new HttpError(403, "Pro is not on sale right now", "billing_closed");
  requireVerifiedOwner(env, who, "buying Pro");
  const live = await env.DB.prepare(
    "SELECT 1 FROM billing_subscriptions WHERE account_id = ? AND status <> 'canceled'",
  )
    .bind(who.accountId)
    .first();
  if (live) throw new HttpError(409, "This account already has a Pro subscription", "already_subscribed");
  const owner = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(who.accountId).first<{ email: string }>();
  if (!owner) throw new HttpError(401, "Not authenticated");

  const id = newId();
  const price = cfg.prices[interval as Interval];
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
  const sold = transaction.items[0]?.price;
  if (
    sold?.unit_price?.amount !== String(PRO_PRICE[interval as Interval]) ||
    sold.unit_price.currency_code !== PRO_PRICE.currency ||
    sold.tax_mode !== "internal"
  ) {
    reportError(new Error("billing: the price at Paddle is not the one shown"), "billing");
    throw unavailable();
  }
  await env.DB.prepare("UPDATE billing_checkouts SET transaction_id = ? WHERE id = ?").bind(transaction.id, id).run();
  const { site } = hosts(env);
  return json({ url: `${site ? `https://${site}` : url.origin}/pay?_ptxn=${encodeURIComponent(transaction.id)}` });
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
