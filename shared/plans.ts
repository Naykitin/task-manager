// What the paid plans cost and hold, for the Worker and the client.

export type PaidPlan = "pro" | "team";
export type Interval = "month" | "year";

/** People who work in the account: the owner and the members. Viewers are never counted. */
export const PEOPLE_LIMIT: Record<"free" | PaidPlan, number> = { free: 1, pro: 3, team: 10 };

/** What a buyer pays, in cents, tax included. The Worker checks it against Paddle's price at every checkout. */
export const PLAN_PRICES = {
  currency: "EUR",
  pro: { month: 499, year: 3900 },
  team: { month: 1499, year: 11900 },
} as const;

export interface PlanChoice {
  plan: PaidPlan;
  interval: Interval;
}

/** Every paid choice, small to big. */
export const PLAN_CHOICES: PlanChoice[] = [
  { plan: "pro", interval: "month" },
  { plan: "pro", interval: "year" },
  { plan: "team", interval: "month" },
  { plan: "team", interval: "year" },
];

/**
 * A live subscription only moves up: to a bigger plan or a longer period, never down in
 * either. Down means cancelling and choosing again when the paid time ends; it would
 * otherwise leave money with Paddle as a credit nobody asked for.
 */
export function canSwitch(from: PlanChoice, to: PlanChoice): boolean {
  const plan = (c: PlanChoice) => (c.plan === "team" ? 1 : 0);
  const period = (c: PlanChoice) => (c.interval === "year" ? 1 : 0);
  return plan(to) >= plan(from) && period(to) >= period(from) && plan(to) + period(to) > plan(from) + period(from);
}
