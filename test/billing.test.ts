// Paid Pro (worker/routes/billing.ts, lib/billing.ts, lib/paddle.ts, payPage.ts) against a
// small in-memory Paddle: nothing leaves the tests.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addMember, api, BASE, grantPlan, ok, PASSWORD, register, type Session } from "./helpers.ts";
import { RENEWAL_SUBJECT, runRenewalNotices } from "../worker/lib/renewalEmail.ts";
import { capturedEmails } from "../worker/lib/email.ts";
import { cancelForDeletion, runBilling } from "../worker/lib/billing.ts";
import { deleteWholeAccount } from "../worker/routes/accountData.ts";
import { exactTime, paddleConfig, salesOpen, validSignature } from "../worker/lib/paddle.ts";
import { routeByHost } from "../worker/hosts.ts";
import { findSql } from "../scripts/admin/queries.ts";
import type { Env } from "../worker/env.ts";

const e = env as unknown as Env;
const MONTH = "pri_0000000000000000000000mnth";
const YEAR = "pri_0000000000000000000000year";
const TEAM_MONTH = "pri_00000000000000000000teammn";
const TEAM_YEAR = "pri_00000000000000000000teamyr";

// ---------------------------------------------------------------- a small Paddle

let seq = 0;
const pid = (p: string) => `${p}_${String(++seq).padStart(26, "0")}`;
const P = {
  customers: new Map<string, any>(),
  transactions: new Map<string, any>(),
  subscriptions: new Map<string, any>(),
  adjustments: [] as any[],
  calls: [] as string[],
  down: false,
  amount: { [MONTH]: "499", [YEAR]: "3900", [TEAM_MONTH]: "1499", [TEAM_YEAR]: "11900" } as Record<string, string>,
  /** What a plan change answers instead of working: an HTTP status, or "lost" (no answer). */
  decline: null as number | "lost" | "charged, no answer" | "locked" | null,
  /** What renewals cost at Paddle, when not the usual price. */
  renewal: null as string | null,
  /** Added to every previewed amount. */
  extra: 0,
};

const data = (d: unknown, status = 200) => Response.json({ data: d }, { status });
const fail = (status: number, code: string) => Response.json({ error: { code, detail: "secret detail" } }, { status });

async function fakePaddle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.host !== "sandbox-api.paddle.com") throw new Error(`unexpected fetch to ${url.host}`);
  if (new Headers(init?.headers).get("authorization") !== `Bearer ${env.PADDLE_API_KEY}`) return fail(403, "forbidden");
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  P.calls.push(`${method} ${url.pathname}`);
  if (P.down) return fail(503, "service_unavailable");
  const [, kind, id, verb] = url.pathname.split("/");
  const q = url.searchParams;
  if (kind === "customers" && !id && method === "GET") return data([...P.customers.values()].filter((c) => c.email === q.get("email")));
  if (kind === "customers" && !id) {
    const c = { id: pid("ctm"), email: body.email };
    P.customers.set(c.id, c);
    return data(c, 201);
  }
  if (kind === "customers" && verb === "portal-sessions") {
    return data({ urls: { general: { overview: `https://sandbox-customer-portal.paddle.com/${id}?token=x` } } }, 201);
  }
  if (kind === "transactions" && !id && method === "POST") {
    const price = body.items[0].price_id;
    const t = {
      id: pid("txn"),
      status: "draft",
      subscription_id: null,
      billing_period: null,
      ...body,
      items: [{ price: { id: price, tax_mode: "internal", unit_price: { amount: P.amount[price], currency_code: "EUR" } } }],
    };
    P.transactions.set(t.id, t);
    return data(t, 201);
  }
  if (kind === "transactions" && !id) return data([...P.transactions.values()].filter((t) => t.subscription_id === q.get("subscription_id")));
  if (kind === "transactions") return P.transactions.has(id) ? data(P.transactions.get(id)) : fail(404, "not_found");
  if (kind === "subscriptions") {
    const s = P.subscriptions.get(id);
    if (!s) return fail(404, "not_found");
    if (method === "PATCH") {
      const price = body.items[0].price_id;
      expect(body).toMatchObject({ proration_billing_mode: "prorated_immediately", on_payment_failure: "prevent_change" });
      const amount = Number(P.amount[price]) - Number(P.amount[s.items[0].price.id]) + P.extra;
      if (verb === "preview") {
        const shown = { id: price, tax_mode: "internal", unit_price: { amount: P.renewal ?? P.amount[price], currency_code: "EUR" } };
        return data({ ...s, items: [{ price: shown }], next_billed_at: "2027-12-30T00:00:00Z", update_summary: { result: { action: "charge", amount: String(amount), currency_code: "EUR" } } });
      }
      if (P.decline === "lost") throw new Error("timeout");
      if (P.decline === "locked") return fail(409, "subscription_locked");
      if (typeof P.decline === "number") return fail(P.decline, "subscription_payment_declined");
      s.items = [{ price: { id: price, billing_cycle: { interval: [YEAR, TEAM_YEAR].includes(price) ? "year" : "month" } } }];
      s.updated_at = next();
      if (P.decline) throw new Error("timeout");
      return data(s);
    }
    if (verb === "cancel") {
      if (body.effective_from !== "immediately") return fail(400, "bad_request");
      s.status = "canceled";
      s.scheduled_change = null;
    }
    s.updated_at = next();
    const include = q.get("include") === "next_transaction" && s.status === "active" && !s.scheduled_change;
    return data({ ...s, ...(include ? { next_transaction: { details: { totals: { grand_total: P.renewal ?? P.amount[s.items[0].price.id], currency_code: "EUR" } } } } : {}) });
  }
  if (kind === "adjustments" && method === "GET") return data(P.adjustments.filter((a) => a.subscription_id === q.get("subscription_id")));
  if (kind === "adjustments") {
    const t = P.transactions.get(body.transaction_id);
    if (P.adjustments.some((a) => a.transaction_id === t.id)) return fail(400, "adjustment_pending_refund_request");
    P.adjustments.push({ ...body, id: pid("adj"), status: "approved", subscription_id: t.subscription_id });
    return data(P.adjustments.at(-1), 201);
  }
  return fail(404, "not_found");
}

/** The buyer pays: Paddle completes the transaction and makes the subscription. */
function pay(txnId: string, over: Record<string, unknown> = {}) {
  const t = P.transactions.get(txnId);
  const price = t.items[0].price.id;
  const ends = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const s = {
    id: pid("sub"),
    status: "active",
    customer_id: t.customer_id,
    items: [{ price: { id: price, billing_cycle: { interval: [YEAR, TEAM_YEAR].includes(price) ? "year" : "month", frequency: 1 } } }],
    current_billing_period: { starts_at: new Date().toISOString(), ends_at: ends },
    scheduled_change: null as any,
    custom_data: t.custom_data,
    ...over,
  };
  P.subscriptions.set(s.id, s);
  Object.assign(t, { status: "completed", subscription_id: s.id, billing_period: s.current_billing_period });
  return s;
}

let clock = Date.now();
/** Later than every earlier event, with Paddle's microseconds. */
const next = () => new Date((clock += 1000)).toISOString().replace("Z", "123Z");

async function sign(body: string, ts = Math.floor(Date.now() / 1000), secret = env.PADDLE_WEBHOOK_SECRET!): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}:${body}`)));
  return `ts=${ts};h1=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function post(body: string, signature: string | null): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature) headers["Paddle-Signature"] = signature;
  const res = await exports.default.fetch(new Request(`${BASE}/api/billing/webhook`, { method: "POST", headers, body }));
  await res.clone().text();
  return res;
}

async function send(type: string, payload: unknown, at = next()): Promise<number> {
  if (type.startsWith("subscription.")) payload = { ...(payload as object), updated_at: at };
  const body = JSON.stringify({ event_id: pid("evt"), event_type: type, occurred_at: at, data: payload });
  return (await post(body, await sign(body))).status;
}

const planOf = async (s: Session) => (await ok("/api/auth/me", { as: s })).user.plan;
const txnOf = (url: string) => new URL(url).searchParams.get("_ptxn")!;
const buy = async (s: Session, interval = "month", plan = "pro") =>
  txnOf((await ok("/api/billing/checkout", { method: "POST", as: s, body: { plan, interval } })).url);
const jobs = async (sub: string) =>
  (await env.DB.prepare("SELECT kind, done_at FROM billing_jobs WHERE subscription_id = ?").bind(sub).all<{ kind: string; done_at: string | null }>()).results;
/** The webhook runs its jobs after answering. */
async function jobDone(sub: string) {
  await vi.waitFor(async () => {
    const all = await jobs(sub);
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((j) => j.done_at)).toBe(true);
  });
}
async function subscriber(email: string, interval = "month", plan = "pro") {
  const owner = await register(email, { plan: "free" });
  const sub = pay(await buy(owner, interval, plan));
  expect(await send("subscription.created", sub)).toBe(200);
  expect(await planOf(owner)).toBe(plan);
  return { owner, sub };
}

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(fakePaddle);
});
beforeEach(() => {
  P.down = false;
  P.decline = null;
  P.extra = 0;
  P.renewal = null;
  P.calls.length = 0;
});
afterAll(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- configuration

describe("configuration", () => {
  it("is off unless every value fits, and never mixes sandbox and live", () => {
    expect(paddleConfig(e)).not.toBeNull();
    const off: Partial<Env>[] = [
      { PADDLE_ENV: undefined },
      { PADDLE_ENV: "live" },
      { PADDLE_API_KEY: undefined },
      { PADDLE_API_KEY: "pdl_live_apikey_x" },
      { PADDLE_CLIENT_TOKEN: "live_000" },
      { PADDLE_CLIENT_TOKEN: 'test_0" onload="x' },
      { PADDLE_WEBHOOK_SECRET: " " },
      { PADDLE_PRICE_YEAR: "" },
      { PADDLE_PRICE_TEAM_YEAR: undefined },
      { PADDLE_PRICE_TEAM_MONTH: MONTH }, // one price for two plans
      { EMAIL_FLOWS: undefined },
    ];
    for (const o of off) expect(paddleConfig({ ...e, ...o }), JSON.stringify(o)).toBeNull();
    expect(salesOpen({ ...e, BILLING: undefined })).toBe(false);
    expect(paddleConfig({ ...e, BILLING: undefined })).not.toBeNull();
  });

  it("times compare as text whatever their precision", () => {
    expect(exactTime("2026-12-30T12:00:00Z")).toBe("2026-12-30T12:00:00.000000000Z");
    expect(exactTime("2026-12-30T12:00:00.5Z")! > exactTime("2026-12-30T12:00:00.123456Z")!).toBe(true);
    for (const bad of [null, "", "yesterday", "2026-12-30", "2026-12-30T12:00:00+01:00"]) expect(exactTime(bad)).toBeNull();
  });
});

// ---------------------------------------------------------------- webhook signature

describe("webhook signature", () => {
  const body = JSON.stringify({ event_type: "x.y", occurred_at: "2026-12-30T12:00:00Z", data: { id: "a" } });

  it("refuses a missing, wrong, old or tampered signature", async () => {
    const now = Math.floor(Date.now() / 1000);
    const good = await sign(body);
    for (const s of [
      null,
      "",
      "nonsense",
      good.replace(/h1=../, "h1=00") === good ? good.replace(/h1=../, "h1=11") : good.replace(/h1=../, "h1=00"),
      await sign(body, now, "another secret"),
      await sign(body, now - 360),
      await sign(body, now + 360),
      good.replace(/ts=\d+/, `ts=${now - 1}`),
    ]) {
      expect((await post(body, s)).status, String(s)).toBe(401);
    }
    expect((await post(body.replace('"a"', '"b"'), good)).status).toBe(401);
    expect((await post(body, good)).status).toBe(200);
  });

  it("accepts either signature while the secret is rotated", async () => {
    const good = await sign(body);
    const other = (await sign(body, undefined, "old")).split(";")[1];
    expect(await validSignature(env.PADDLE_WEBHOOK_SECRET!, good.replace(";", `;${other};`), body)).toBe(true);
  });

  it("refuses signed nonsense without a 500", async () => {
    for (const b of ["not json", "[]", "{}", '{"event_type":"subscription.created","occurred_at":"2026-12-30T12:00:00Z","data":{"id":"x"}}']) {
      expect((await post(b, await sign(b))).status, b).toBe(400);
    }
  });
});

// ---------------------------------------------------------------- buying

describe("buying Pro", () => {
  it("goes from Free to Pro on Paddle's message only", async () => {
    const owner = await register("buyer@example.test", { plan: "free" });
    expect(await ok("/api/billing", { as: owner })).toMatchObject({ open: true, plan: "free", subscription: null, prices: { pro: { month: 499, year: 3900 }, team: { month: 1499, year: 11900 } } });
    const { url } = await ok("/api/billing/checkout", { method: "POST", as: owner, body: { plan: "pro", interval: "year" } });
    expect(url).toBe(`${BASE}/pay?_ptxn=${txnOf(url)}`);
    const t = P.transactions.get(txnOf(url));
    expect(t.items[0].price.id).toBe(YEAR);
    expect(P.customers.get(t.customer_id).email).toBe("buyer@example.test");
    // Coming back from the pay page proves nothing.
    await ok("/api/billing/refresh", { method: "POST", as: owner });
    expect(await planOf(owner)).toBe("free");

    const sub = pay(t.id);
    expect(await send("subscription.created", sub)).toBe(200);
    expect(await planOf(owner)).toBe("pro");
    const b = await ok("/api/billing", { as: owner });
    expect(b.subscription).toEqual({
      status: "active",
      plan: "pro",
      interval: "year",
      period_ends_at: sub.current_billing_period.ends_at,
      cancel_at: null,
      portal: true,
    });
    expect((await api("/api/billing/checkout", { method: "POST", as: owner, body: { plan: "pro", interval: "month" } })).body.code).toBe("already_subscribed");
  });

  it("asks Paddle itself when the webhook is late", async () => {
    const owner = await register("late@example.test", { plan: "free" });
    pay(await buy(owner));
    await ok("/api/billing/refresh", { method: "POST", as: owner });
    expect(await planOf(owner)).toBe("pro");
  });

  it("gives the plan to the members too, and only the owner sees or buys it", async () => {
    const { owner } = await subscriber("team-buyer@example.test");
    const member = await addMember(owner, "team-buyer-m@example.test", "member");
    const viewer = await addMember(owner, "team-buyer-v@example.test", "viewer", { scope: "all" });
    expect(await planOf(member)).toBe("pro");
    for (const as of [member, viewer]) {
      expect((await api("/api/billing", { as })).status).toBe(403);
      for (const a of ["checkout", "preview", "change", "portal", "refresh"]) {
        const r = await api(`/api/billing/${a}`, { method: "POST", as, body: { plan: "pro", interval: "month" } });
        expect(r.status, a).toBe(403);
      }
    }
    expect((await api("/api/billing")).status).toBe(401);
    expect(P.calls.filter((c) => c.includes("portal"))).toEqual([]);
  });

  it("needs a confirmed email and a valid interval", async () => {
    const owner = await register("unconfirmed@example.test", { plan: "free", verified: false });
    const r = await api("/api/billing/checkout", { method: "POST", as: owner, body: { plan: "pro", interval: "month" } });
    expect([r.status, r.body.code]).toEqual([403, "email_unverified"]);
    expect((await api("/api/billing/checkout", { method: "POST", as: owner, body: { plan: "pro", interval: "week" } })).status).toBe(400);
    expect(P.calls).toEqual([]);
  });

  it("never sells at a price other than the one shown", async () => {
    const owner = await register("wrong-price@example.test", { plan: "free" });
    P.amount[MONTH] = "599";
    try {
      const r = await api("/api/billing/checkout", { method: "POST", as: owner, body: { plan: "pro", interval: "month" } });
      expect([r.status, r.body.code]).toEqual([502, "billing_unavailable"]);
    } finally {
      P.amount[MONTH] = "499";
    }
  });

  it("says so when Paddle is down, without its details", async () => {
    const owner = await register("down@example.test", { plan: "free" });
    P.down = true;
    const r = await api("/api/billing/checkout", { method: "POST", as: owner, body: { plan: "pro", interval: "month" } });
    expect([r.status, r.body.code]).toEqual([502, "billing_unavailable"]);
    expect(r.text).not.toContain("secret detail");
  });
});

// ---------------------------------------------------------------- the life of a subscription

describe("subscription state", () => {
  it("keeps Pro while past due and until a cancellation takes effect, then goes back to Free", async () => {
    const { owner, sub } = await subscriber("life@example.test");
    const until = sub.current_billing_period.ends_at;
    await send("subscription.updated", { ...sub, scheduled_change: { action: "cancel", effective_at: until } });
    expect(await planOf(owner)).toBe("pro");
    expect((await ok("/api/billing", { as: owner })).subscription.cancel_at).toBe(until);
    await send("subscription.updated", { ...sub, scheduled_change: null });
    expect((await ok("/api/billing", { as: owner })).subscription.cancel_at).toBeNull();
    await send("subscription.past_due", { ...sub, status: "past_due" });
    expect(await planOf(owner)).toBe("pro");
    await send("subscription.paused", { ...sub, status: "paused" });
    expect(await planOf(owner)).toBe("free");
    // Paused is still a subscription: no second one next to it.
    expect((await api("/api/billing/checkout", { method: "POST", as: owner, body: { plan: "pro", interval: "month" } })).status).toBe(409);
    await send("subscription.canceled", { ...sub, status: "canceled", current_billing_period: null });
    expect(await planOf(owner)).toBe("free");
    // And Pro can be bought again.
    await buy(owner);
  });

  it("ignores repeats and events that arrive out of order", async () => {
    const owner = await register("order@example.test", { plan: "free" });
    const sub = pay(await buy(owner));
    const [t1, t2] = [next(), next()];
    await send("subscription.updated", { ...sub, status: "active" }, t1);
    await send("subscription.canceled", { ...sub, status: "canceled" }, t2);
    await send("subscription.updated", { ...sub, status: "active" }, t1);
    await send("subscription.created", sub, t1);
    expect(await planOf(owner)).toBe("free");
  });

  it("a cancellation or a refund seen before the subscription itself still counts", async () => {
    const a = await register("early-cancel@example.test", { plan: "free" });
    const s1 = pay(await buy(a, "year"));
    const [t1, t2] = [next(), next()];
    await send("subscription.canceled", { ...s1, status: "canceled" }, t2);
    await send("subscription.created", s1, t1);
    expect(await planOf(a)).toBe("free");

    const b = await register("early-refund@example.test", { plan: "free" });
    const txn = await buy(b);
    const s2 = pay(txn);
    const at = next();
    await send("adjustment.updated", { id: pid("adj"), action: "refund", type: "full", status: "approved", subscription_id: s2.id, transaction_id: txn });
    await jobDone(s2.id);
    await send("subscription.created", { ...s2, status: "active" }, at);
    expect(await planOf(b)).toBe("free");
    // Neither blocks buying again.
    await buy(a);
    await buy(b);
  });

  it("does not touch a gift", async () => {
    const { owner, sub } = await subscriber("gift@example.test");
    await grantPlan(owner.id, "team");
    expect(await planOf(owner)).toBe("team");
    await send("subscription.canceled", { ...sub, status: "canceled" });
    expect(await planOf(owner)).toBe("team");
  });

  it("the hourly job notices what a lost webhook did not say", async () => {
    const { owner, sub } = await subscriber("lost@example.test");
    P.subscriptions.get(sub.id).status = "canceled";
    P.calls.length = 0;
    await runBilling(e);
    expect(P.calls).not.toContain(`GET /subscriptions/${sub.id}`); // the period still runs
    await env.DB.prepare("UPDATE billing_subscriptions SET period_ends_at = '2026-01-01T00:00:00.000Z', checked_at = '2026-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(sub.id)
      .run();
    expect(await runBilling(e)).toContain(owner.id);
    expect(await planOf(owner)).toBe("free");
  });
});

// ---------------------------------------------------------------- changing the plan

describe("changing the plan", () => {
  const TEAM = { plan: "team", interval: "month" };
  const call = (s: Session, action: string, body: unknown) => api(`/api/billing/${action}`, { method: "POST", as: s, body });

  it("shows the cost, charges it and switches at once", async () => {
    const { owner, sub } = await subscriber("upgrade@example.test");
    const p = await ok("/api/billing/preview", { method: "POST", as: owner, body: TEAM });
    expect(p).toEqual({ amount: 1000, currency: "EUR", next_at: "2027-12-30T00:00:00Z" });
    expect(await planOf(owner)).toBe("pro");
    expect((await call(owner, "change", { ...TEAM, amount: p.amount })).status).toBe(200);
    expect(await planOf(owner)).toBe("team");
    expect((await ok("/api/billing", { as: owner })).subscription).toMatchObject({ plan: "team", interval: "month" });
    // The webhook about the same change, and a late one from before it, keep Team.
    await send("subscription.updated", P.subscriptions.get(sub.id));
    expect(await planOf(owner)).toBe("team");
    // Team can be bought directly too.
    expect(await planOf((await subscriber("team-direct@example.test", "year", "team")).owner)).toBe("team");
  });

  it("only moves up", async () => {
    const { owner } = await subscriber("down@team.example.test", "year", "team");
    const { owner: yearly } = await subscriber("yearly@example.test", "year");
    for (const [who, body] of [
      [owner, { plan: "pro", interval: "year" }],
      [owner, TEAM],
      [owner, { plan: "team", interval: "year" }],
      [yearly, TEAM],
      [yearly, { plan: "pro", interval: "month" }],
    ] as const) {
      expect((await call(who, "preview", body)).status, JSON.stringify(body)).toBe(400);
      expect((await call(who, "change", { ...body, amount: 99999 })).status, JSON.stringify(body)).toBe(400);
    }
    expect(P.calls.filter((c) => c.startsWith("PATCH"))).toEqual([]);
    expect((await call(yearly, "preview", { plan: "team", interval: "year" })).body.amount).toBe(8000);
  });

  it("never charges more than was shown", async () => {
    const { owner } = await subscriber("dearer@example.test");
    P.extra = 1;
    const r = await call(owner, "change", { ...TEAM, amount: 1000 });
    expect([r.status, r.body.code]).toEqual([409, "amount_changed"]);
    for (const amount of [undefined, "1000", 10.5]) expect((await call(owner, "change", { ...TEAM, amount })).status).toBe(400);
    expect(await planOf(owner)).toBe("pro");
    P.extra = -300; // less is fine
    expect((await call(owner, "change", { ...TEAM, amount: 1000 })).status).toBe(200);
  });

  it("keeps the plan when the card is declined", async () => {
    const { owner } = await subscriber("declined@example.test");
    P.decline = 400;
    const r = await call(owner, "change", { ...TEAM, amount: 1000 });
    expect([r.status, r.body.code]).toEqual([402, "payment_failed"]);
    expect(await planOf(owner)).toBe("pro");
    P.decline = null; // another card
    expect((await call(owner, "change", { ...TEAM, amount: 1000 })).status).toBe(200);
  });

  it("one change at a time, whatever the tabs do", async () => {
    const { owner } = await subscriber("two-tabs@example.test");
    const both = await Promise.all([
      call(owner, "change", { ...TEAM, amount: 1000 }),
      call(owner, "change", { plan: "pro", interval: "year", amount: 3401 }),
      call(owner, "change", { ...TEAM, amount: 1000 }),
    ]);
    // The others meet the lock (409) or, once it is gone, a plan that is not "up" any more (400).
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect(both.every((r) => [200, 400, 409].includes(r.status))).toBe(true);
    expect(P.calls.filter((c) => c.startsWith("PATCH") && !c.endsWith("/preview"))).toHaveLength(1);
    // The lock is gone with the answer: a repeat is refused for what it is.
    if ((await planOf(owner)) === "team") expect((await call(owner, "change", { ...TEAM, amount: 1000 })).status).toBe(400);
  });

  it("decides on what Paddle has, not on our copy", async () => {
    const { owner, sub } = await subscriber("stale@example.test");
    P.subscriptions.get(sub.id).items = [{ price: { id: TEAM_MONTH, billing_cycle: { interval: "month" } } }]; // its webhook is lost
    const r = await call(owner, "change", { plan: "pro", interval: "year", amount: 99999 });
    expect(r.status).toBe(400);
    expect(await planOf(owner)).toBe("team");
  });

  it("finds out itself when the answer is lost after the charge; otherwise holds off a second try", async () => {
    const paid = await subscriber("lost-answer@example.test");
    P.decline = "charged, no answer";
    expect((await call(paid.owner, "change", { ...TEAM, amount: 1000 })).status).toBe(200);
    expect(await planOf(paid.owner)).toBe("team");
    for (const d of ["lost", "locked"] as const) {
      const { owner } = await subscriber(`unsure-${d}@example.test`);
      P.decline = d;
      expect((await call(owner, "change", { ...TEAM, amount: 1000 })).body.code, d).toBe("billing_unknown");
      P.decline = null;
      expect((await call(owner, "change", { ...TEAM, amount: 1000 })).body.code, d).toBe("change_in_progress");
      await env.DB.prepare("UPDATE billing_subscriptions SET change_until = '2026-01-01T00:00:00.000Z' WHERE account_id = ?").bind(owner.id).run();
      expect((await call(owner, "change", { ...TEAM, amount: 1000 })).status, d).toBe(200);
    }
  });

  it("refuses when renewals would cost something else than shown", async () => {
    const { owner } = await subscriber("renewal@example.test");
    P.renewal = "1999";
    expect((await call(owner, "change", { ...TEAM, amount: 1000 })).body.code).toBe("billing_unavailable");
    expect(await planOf(owner)).toBe("pro");
  });

  it("takes no money for a subscription that is cancelled, even when only Paddle knows it", async () => {
    const { owner, sub } = await subscriber("cancelled-switch@example.test");
    const scheduled = { action: "cancel", effective_at: sub.current_billing_period.ends_at };
    P.subscriptions.get(sub.id).scheduled_change = scheduled;
    let r = await call(owner, "change", { ...TEAM, amount: 1000 });
    expect([r.status, r.body.code]).toEqual([409, "subscription_cancelled"]);
    await send("subscription.updated", { ...sub, scheduled_change: scheduled });
    P.calls.length = 0;
    r = await call(owner, "change", { ...TEAM, amount: 1000 });
    expect([r.status, r.body.code]).toEqual([409, "subscription_cancelled"]);
    await send("subscription.past_due", { ...sub, status: "past_due", scheduled_change: null });
    P.subscriptions.get(sub.id).status = "past_due";
    expect((await call(owner, "change", { ...TEAM, amount: 1000 })).body.code).toBe("subscription_not_active");
    expect(P.calls.filter((c) => c.startsWith("PATCH"))).toEqual([]);
    expect((await call(await register("nosub@example.test", { plan: "free" }), "preview", TEAM)).status).toBe(404);
  });

  it("a price that is no longer sold keeps its plan", async () => {
    const { owner, sub } = await subscriber("old-price@example.test", "month", "team");
    await send("subscription.updated", { ...sub, items: [{ price: { id: "pri_00000000000000000000000009", billing_cycle: { interval: "month" } } }] });
    expect(await planOf(owner)).toBe("team");
  });

  it("a gift and a subscription together give the better of the two", async () => {
    const { owner } = await subscriber("gift-pro@example.test", "month", "team");
    await grantPlan(owner.id, "pro");
    expect(await planOf(owner)).toBe("team");
  });
});

// ---------------------------------------------------------------- whose subscription

describe("whose subscription it is", () => {
  it("only our checkout decides: a made-up or foreign one gives nothing", async () => {
    const victim = await register("victim@example.test", { plan: "free" });
    const other = await register("other-buyer@example.test", { plan: "free" });
    const txn = await buy(other);
    const base = pay(txn);
    const forged = [
      { naykit_checkout: "nope", naykit_account: victim.id, naykit_site: "local" },
      { naykit_account: victim.id, naykit_site: "local" },
      { ...base.custom_data, naykit_site: "app.elsewhere.test" },
      null,
    ];
    for (const custom_data of forged) {
      const id = pid("sub");
      expect(await send("subscription.created", { ...base, id, custom_data })).toBe(200);
      expect(await jobs(id)).toEqual([]);
    }
    expect(await planOf(victim)).toBe("free");
    expect(await planOf(other)).toBe("free");
    const cheap = { ...base, id: pid("sub"), items: [{ price: { id: "pri_00000000000000000000000001", billing_cycle: { interval: "month" } } }] };
    await send("subscription.created", cheap);
    expect(await planOf(other)).toBe("free");
  });

  it("no portal link to a customer the buyer typed in at the checkout", async () => {
    const target = await subscriber("portal-target@example.test");
    const owner = await register("portal-thief@example.test", { plan: "free" });
    const sub = pay(await buy(owner), { customer_id: target.sub.customer_id });
    await send("subscription.created", sub);
    expect(await planOf(owner)).toBe("pro");
    expect((await ok("/api/billing", { as: owner })).subscription.portal).toBe(false);
    P.calls.length = 0;
    const r = await api("/api/billing/portal", { method: "POST", as: owner });
    expect([r.status, r.body.code]).toEqual([409, "portal_by_email"]);
    expect(P.calls).toEqual([]);
    // The real customer gets a link to their own record, and a later event cannot swap it.
    expect((await ok("/api/billing/portal", { method: "POST", as: target.owner })).url).toContain(target.sub.customer_id);
    await send("subscription.updated", { ...target.sub, customer_id: sub.id });
    expect((await api("/api/billing/portal", { method: "POST", as: target.owner })).status).toBe(409);
  });

  it("a second subscription is cancelled and paid back, the first stays", async () => {
    const owner = await register("twice@example.test", { plan: "free" });
    const [a, b, c] = [await buy(owner, "month"), await buy(owner, "year"), await buy(owner, "month")];
    const [first, second] = [pay(a), pay(b)];
    await send("subscription.created", first);
    await send("subscription.created", second);
    await jobDone(second.id);
    expect(P.subscriptions.get(second.id).status).toBe("canceled");
    expect(P.subscriptions.get(first.id).status).toBe("active");
    expect(P.adjustments.filter((x) => x.action === "refund" && x.type === "full").map((x) => x.transaction_id)).toEqual([b]);
    // One first seen paused could come back and charge: the same.
    const third = pay(c, { status: "paused" });
    await send("subscription.paused", third);
    await jobDone(third.id);
    expect(P.subscriptions.get(third.id).status).toBe("canceled");
    // Paddle's repeats do not refund twice.
    await send("subscription.updated", { ...second, status: "active" });
    await runBilling(e);
    expect(P.adjustments.filter((x) => x.transaction_id === b)).toHaveLength(1);
    expect(await planOf(owner)).toBe("pro");
  });
});

// ---------------------------------------------------------------- refunds

describe("refunds", () => {
  const refund = (sub: any, txn: string, over = {}) => ({
    id: pid("adj"),
    action: "refund",
    type: "full",
    status: "approved",
    subscription_id: sub.id,
    transaction_id: txn,
    ...over,
  });
  const txnFor = (sub: any) => [...P.transactions.values()].find((t) => t.subscription_id === sub.id).id as string;

  it("a full refund of the current period ends Pro", async () => {
    const { owner, sub } = await subscriber("refund@example.test");
    await send("adjustment.created", refund(sub, txnFor(sub), { status: "pending_approval" }));
    await send("adjustment.updated", refund(sub, txnFor(sub), { type: "partial" }));
    expect(await jobs(sub.id)).toEqual([]);
    await send("adjustment.updated", refund(sub, txnFor(sub)));
    await jobDone(sub.id);
    expect(P.subscriptions.get(sub.id).status).toBe("canceled");
    expect(await planOf(owner)).toBe("free");
  });

  it("a refund of an old period does not", async () => {
    const { owner, sub } = await subscriber("old-refund@example.test");
    const old = { id: pid("txn"), status: "completed", subscription_id: sub.id, billing_period: { ends_at: "2026-01-01T00:00:00Z" }, custom_data: sub.custom_data };
    P.transactions.set(old.id, old);
    await send("adjustment.updated", refund(sub, old.id));
    await jobDone(sub.id);
    expect(P.subscriptions.get(sub.id).status).toBe("active");
    expect(await planOf(owner)).toBe("pro");
  });

  it("leaves the sales of another deployment alone", async () => {
    const foreign = { id: pid("sub"), status: "active", custom_data: { naykit_site: "app.elsewhere.test" }, items: [] };
    P.subscriptions.set(foreign.id, foreign);
    const t = { id: pid("txn"), status: "completed", subscription_id: foreign.id, billing_period: null, custom_data: foreign.custom_data };
    P.transactions.set(t.id, t);
    await send("adjustment.updated", refund(foreign, t.id));
    await jobDone(foreign.id);
    expect(P.subscriptions.get(foreign.id).status).toBe("active");
  });

  it("a failing call is tried again later", async () => {
    const { owner, sub } = await subscriber("retry@example.test");
    P.down = true;
    await send("adjustment.updated", refund(sub, txnFor(sub)));
    await vi.waitFor(async () => expect((await env.DB.prepare("SELECT attempts FROM billing_jobs WHERE subscription_id = ?").bind(sub.id).first<any>()).attempts).toBe(1));
    P.down = false;
    await runBilling(e); // not due yet
    expect(await planOf(owner)).toBe("pro");
    await env.DB.prepare("UPDATE billing_jobs SET next_at = '2026-01-01T00:00:00.000Z' WHERE subscription_id = ?").bind(sub.id).run();
    await runBilling(e);
    expect(await planOf(owner)).toBe("free");
  });
});

// ---------------------------------------------------------------- deleting the account

describe("deleting an account with a subscription", () => {
  const del = (s: Session) => api("/api/account/delete", { method: "POST", as: s, body: { password: PASSWORD, confirm: "DELETE" } });

  it("deletes nothing while Paddle cannot confirm the cancellation, then cancels first", async () => {
    const { owner, sub } = await subscriber("leaver@example.test");
    P.down = true;
    const r = await del(owner);
    expect([r.status, r.body.code]).toEqual([502, "billing_unavailable"]);
    expect(await planOf(owner)).toBe("pro");
    P.down = false;
    expect((await del(owner)).status).toBe(200);
    expect(P.subscriptions.get(sub.id).status).toBe("canceled");
    for (const t of ["billing_subscriptions", "billing_checkouts"]) {
      expect(await env.DB.prepare(`SELECT 1 FROM ${t} WHERE account_id = ?`).bind(owner.id).first()).toBeNull();
    }
  });

  it("a late event about the old subscription never refunds its past payments", async () => {
    const { owner, sub } = await subscriber("late-event@example.test");
    const ended = await subscriber("late-event-ended@example.test");
    await send("subscription.canceled", { ...ended.sub, status: "canceled" });
    for (const [who, s] of [[owner, sub], [ended.owner, ended.sub]] as const) {
      expect((await del(who)).status).toBe(200);
      await send("subscription.updated", { ...s, status: "active" });
      await runBilling(e);
      expect(P.adjustments.filter((a) => a.subscription_id === s.id)).toEqual([]);
    }
  });

  it("a payment that lands in the middle of the deletion is cancelled and paid back", async () => {
    const { owner, sub } = await subscriber("mid-delete@example.test");
    await deleteWholeAccount(e, owner.id); // as if it arrived after cancelForDeletion looked
    await runBilling(e);
    expect(P.subscriptions.get(sub.id).status).toBe("canceled");
    expect(P.adjustments.filter((a) => a.subscription_id === sub.id)).toHaveLength(1);
  });

  it("refuses too when Paddle is no longer configured", async () => {
    const { owner } = await subscriber("unconfigured@example.test");
    await expect(cancelForDeletion({ ...e, PADDLE_API_KEY: undefined }, owner.id)).rejects.toMatchObject({ status: 502 });
  });

  it("a payment that arrives after the deletion is cancelled and paid back", async () => {
    const owner = await register("ghost@example.test", { plan: "free" });
    const txn = await buy(owner);
    expect((await del(owner)).status).toBe(200);
    // Months later: even the note that the account was deleted is gone.
    await env.DB.prepare("DELETE FROM deleted_accounts WHERE id = ?").bind(owner.id).run();
    const sub = pay(txn);
    await send("subscription.created", sub);
    await jobDone(sub.id);
    expect(P.subscriptions.get(sub.id).status).toBe("canceled");
    expect(P.adjustments.some((a) => a.transaction_id === txn)).toBe(true);
  });

  it("the export has the subscription, and the operator CLI sees it is open", async () => {
    const { owner, sub } = await subscriber("export-billing@example.test");
    const exp = await api("/api/account/export", { as: owner });
    expect(exp.text).toContain(sub.id);
    const row = await env.DB.prepare(findSql(owner.email)).first<any>();
    expect([row.open_subscriptions, row.plan]).toEqual([1, "pro"]);
  });
});

// ---------------------------------------------------------------- the renewal notice

describe("before a yearly plan renews", () => {
  const DAY = 86_400_000;
  const mails = (to: string) => capturedEmails().filter((m) => m.to === to && m.subject === RENEWAL_SUBJECT);
  /** A subscriber whose paid period ends in `days`. */
  async function renewing(email: string, days: number, plan = "pro", interval = "year") {
    const s = await subscriber(email, interval, plan);
    const ends_at = new Date(Date.now() + days * DAY).toISOString();
    const live = P.subscriptions.get(s.sub.id);
    live.current_billing_period = { ...live.current_billing_period, ends_at };
    await send("subscription.updated", live);
    return { ...s, live, ends_at };
  }

  it("the owner hears once, 20 days ahead, the date and Paddle's amount", async () => {
    const near = await renewing("renews@example.test", 19, "team");
    const far = await renewing("renews-later@example.test", 21);
    const monthly = await renewing("renews-monthly@example.test", 10, "pro", "month");
    P.renewal = "10999"; // a credit at Paddle: the card is charged less
    expect(await runRenewalNotices(e)).toBe(1);
    expect(await runRenewalNotices(e)).toBe(0);
    const [m, ...more] = mails(near.owner.email);
    expect(more).toEqual([]);
    const date = new Date(near.ends_at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
    expect(m.text).toContain(`Your yearly Naykit Team plan renews on ${date}, ${near.ends_at.slice(11, 16)} UTC.`);
    expect(m.text).toContain("will then charge 109.99 EUR, tax included");
    expect(m.text).toContain("/settings/plan");
    expect(m.text).toContain("it is about a payment");
    expect(m.headers).toBeUndefined();
    expect(m.text).not.toMatch(/[^.:!?)\n]\n *[a-z]/);
    expect([...mails(far.owner.email), ...mails(monthly.owner.email)]).toEqual([]);
    // Two days later the other one is due; next year's renewal is a new one. (The cap of one
    // attempt a day is counted by the real clock.)
    expect(await runRenewalNotices(e, Date.now() + 2 * DAY)).toBe(1);
    near.live.current_billing_period.ends_at = new Date(Date.now() + 384 * DAY).toISOString();
    await send("subscription.updated", near.live);
    await env.DB.prepare("DELETE FROM email_recipient_counts").run();
    expect(await runRenewalNotices(e, Date.now() + 366 * DAY)).toBe(1);
  });

  it("a plan change after the email makes a new one due, with the new price", async () => {
    const { owner } = await renewing("renews-switch@example.test", 18);
    expect(await runRenewalNotices(e)).toBe(1);
    await ok("/api/billing/change", { method: "POST", as: owner, body: { plan: "team", interval: "year", amount: 8000 } });
    expect(await runRenewalNotices(e, Date.now() + DAY)).toBe(0); // one a day at most per address (counted by the real clock)
    await env.DB.prepare("DELETE FROM email_recipient_counts").run();
    expect(await runRenewalNotices(e, Date.now() + DAY)).toBe(1);
    expect(mails(owner.email).map((m) => /charge (\S+ EUR)/.exec(m.text)![1])).toEqual(["39.00 EUR", "119.00 EUR"]);
  });

  it("says nothing about a subscription that was just cancelled, and learns of it", async () => {
    const { owner, live, ends_at } = await renewing("renews-not@example.test", 5);
    live.scheduled_change = { action: "cancel", effective_at: ends_at }; // the webhook is late
    expect(await runRenewalNotices(e)).toBe(0);
    expect(mails(owner.email)).toEqual([]);
    expect((await ok("/api/billing", { as: owner })).subscription.cancel_at).toBe(ends_at);
  });

  it("tries again after a failure, and one that keeps failing does not hold up the rest", async () => {
    const bad = await Promise.all([1, 2, 3].map((i) => renewing(`renews-bad-${i}@example.test`, 6)));
    for (const b of bad) P.subscriptions.delete(b.sub.id);
    const { owner } = await renewing("renews-good@example.test", 7);
    P.down = true;
    expect(await runRenewalNotices(e)).toBe(0);
    P.down = false;
    for (let i = 1; i <= 4 && mails(owner.email).length === 0; i++) await runRenewalNotices(e, Date.now() + i * 3_600_000);
    expect(mails(owner.email)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- the pay page

describe("pay page", () => {
  const page = { fetch: async () => new Response('<html><body><a data-back href="/settings/plan">b</a></body></html>', { headers: { "content-type": "text/html", "content-security-policy": "default-src 'self'" } }) };
  const get = (href: string, over: Partial<Env>) => {
    const req = new Request(href);
    return routeByHost(req, { ...e, ASSETS: page, ...over } as unknown as Env, new URL(href), false);
  };
  const split = { APP_HOST: "app.naykit.test", SITE_HOST: "naykit.test" };

  it("runs Paddle's script on the site host only", async () => {
    const res = (await get("https://naykit.test/pay?_ptxn=txn_1", split))!;
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("script-src 'self' https://cdn.paddle.com;");
    expect(csp).toContain("frame-src https://sandbox-buy.paddle.com;");
    expect(csp).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).toContain('data-app="https://app.naykit.test"');
    expect(html).toContain('href="https://app.naykit.test/settings/plan"');
    const app = (await get("https://app.naykit.test/pay?_ptxn=txn_1", split))!;
    expect([app.status, app.headers.get("location")]).toEqual([308, "https://naykit.test/pay?_ptxn=txn_1"]);
  });

  it("does not exist without billing, or without a site host of its own", async () => {
    expect((await get("https://naykit.test/pay", { ...split, PADDLE_API_KEY: undefined }))!.status).toBe(404);
    expect((await get("https://app.naykit.test/pay", { APP_HOST: "app.naykit.test", SITE_HOST: "" }))!.status).toBe(404);
  });
});
