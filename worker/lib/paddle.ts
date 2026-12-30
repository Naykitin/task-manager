// Paddle (merchant of record): configuration, API client and webhook signatures.
// Nothing here knows about accounts; that is lib/billing.ts.
//
// Vars (public): PADDLE_ENV "sandbox" | "live", PADDLE_CLIENT_TOKEN, PADDLE_PRICE_MONTH,
// PADDLE_PRICE_YEAR. Secrets: PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET.
import type { Env } from "../env.ts";
import { hosts } from "../hosts.ts";
import { emailFlowsEnabled } from "./flags.ts";

export type Interval = "month" | "year";

/** What a buyer pays, tax included. Checked against Paddle's price before every checkout. */
export const PRO_PRICE: { currency: "EUR"; month: number; year: number } = { currency: "EUR", month: 499, year: 3900 };

export interface PaddleConfig {
  sandbox: boolean;
  apiKey: string;
  webhookSecret: string;
  clientToken: string;
  prices: Record<Interval, string>;
  /** This deployment's name in custom_data, so two of them never act on each other's sales. */
  site: string;
}

const PRICE_ID = /^pri_[a-z0-9]{26}$/;

/**
 * The configuration, or null when billing is not set up here (its routes then answer 404).
 * Needs EMAIL_FLOWS: a purchase is tied to a confirmed address. A key of the other
 * environment is refused, so a sandbox deployment can never charge real cards.
 */
export function paddleConfig(env: Env): PaddleConfig | null {
  if (!emailFlowsEnabled(env)) return null;
  const v = (s: string | undefined) => s?.trim() ?? "";
  const sandbox = v(env.PADDLE_ENV) === "sandbox";
  if (!sandbox && v(env.PADDLE_ENV) !== "live") return null;
  const apiKey = v(env.PADDLE_API_KEY);
  const webhookSecret = v(env.PADDLE_WEBHOOK_SECRET);
  const clientToken = v(env.PADDLE_CLIENT_TOKEN);
  const prices = { month: v(env.PADDLE_PRICE_MONTH), year: v(env.PADDLE_PRICE_YEAR) };
  if (!apiKey.startsWith(sandbox ? "pdl_sdbx_" : "pdl_live_")) return null;
  if (!new RegExp(`^${sandbox ? "test" : "live"}_[a-z0-9]+$`).test(clientToken)) return null;
  if (!webhookSecret || !PRICE_ID.test(prices.month) || !PRICE_ID.test(prices.year)) return null;
  return { sandbox, apiKey, webhookSecret, clientToken, prices, site: hosts(env).app ?? "local" };
}

/** New purchases are open. With BILLING off, existing subscriptions keep working. */
export function salesOpen(env: Env): boolean {
  return env.BILLING === "1" && paddleConfig(env) !== null;
}

export class PaddleError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(`Paddle answered ${status} ${code}`);
  }
}

/** One API call; the `data` of the answer. Throws PaddleError (status 0: no answer). */
export async function paddle<T>(cfg: PaddleConfig, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  let res: Response;
  let parsed: { data?: T; error?: { code?: unknown } } | null;
  try {
    res = await fetch(`https://${cfg.sandbox ? "sandbox-" : ""}api.paddle.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${cfg.apiKey}`,
        "paddle-version": "1",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    parsed = (await res.json().catch(() => null)) as typeof parsed;
  } catch {
    throw new PaddleError(0, "unreachable");
  }
  if (!res.ok) {
    const code = parsed?.error?.code;
    throw new PaddleError(res.status, typeof code === "string" && /^[a-z0-9_]{1,80}$/.test(code) ? code : "error");
  }
  if (!parsed || parsed.data === undefined) throw new PaddleError(res.status, "bad_answer");
  return parsed.data;
}

/** The parts of a Paddle subscription we use. */
export interface PaddleSubscription {
  id: string;
  status: string;
  customer_id: string;
  items: { price?: { id?: string; billing_cycle?: { interval?: string } | null } }[];
  current_billing_period: { ends_at: string } | null;
  scheduled_change: { action: string; effective_at: string } | null;
  custom_data: Record<string, unknown> | null;
}

export interface PaddleTransaction {
  id: string;
  status: string;
  subscription_id: string | null;
  billing_period: { ends_at: string } | null;
  custom_data: Record<string, unknown> | null;
  items: { price?: { unit_price?: { amount?: string; currency_code?: string }; tax_mode?: string } }[];
}

/** How far a webhook's timestamp may be off. Paddle re-signs every retry. */
export const SIGNATURE_TOLERANCE_S = 300;

/** Paddle-Signature: "ts=<unix>;h1=<hex>" (several h1 while a secret is rotated), HMAC-SHA256 of "ts:body". */
export async function validSignature(secret: string, header: string | null, body: string, now = Date.now()): Promise<boolean> {
  if (!header || header.length > 1000) return false;
  const parts = header.split(";").map((p) => p.trim().split("="));
  const ts = parts.find(([k]) => k === "ts")?.[1] ?? "";
  if (!/^\d{1,12}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > SIGNATURE_TOLERANCE_S) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const [k, v] of parts.slice(0, 6)) {
    if (k !== "h1" || !/^[0-9a-f]{64}$/.test(v ?? "")) continue;
    const mac = Uint8Array.from(v.match(/../g)!, (h) => parseInt(h, 16));
    if (await crypto.subtle.verify("HMAC", key, mac, enc.encode(`${ts}:${body}`))) return true;
  }
  return false;
}

/** An RFC 3339 UTC time with exactly nine decimals, so times compare as text. Null when it is not one. */
export function exactTime(s: unknown): string | null {
  const m = typeof s === "string" ? /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(s) : null;
  return m ? `${m[1]}.${(m[2] ?? "").padEnd(9, "0")}Z` : null;
}
