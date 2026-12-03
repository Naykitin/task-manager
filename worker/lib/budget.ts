import type { BudgetSetting } from "../../shared/types.ts";
import type { Identity } from "../auth.ts";
import { HttpError } from "../util.ts";

// Budgets on clients and boards (migrations/0019_budgets.sql). Three columns:
// budget_kind 'hours' | 'money', budget_amount (seconds for hours, minor units of the
// client's currency for money), budget_period 'total' | 'month'. All NULL = none.

export interface BudgetColumns {
  budget_kind: string | null;
  budget_amount: number | null;
  budget_period: string | null;
}

export const BUDGET_COLUMNS = "budget_kind, budget_amount, budget_period";

const MAX_HOURS = 100_000;
const MAX_MINOR = 1_000_000_000_000; // 10 billion in major units: plenty, and exact in a double

/**
 * The `budget` field of a PATCH: null clears it, otherwise
 * { kind: "hours", hours, period? } or { kind: "money", amount_minor, period? }.
 * Returns the three column values to store.
 */
export function parseBudget(v: unknown): [string | null, number | null, string | null] {
  if (v === null) return [null, null, null];
  if (!v || typeof v !== "object") throw new HttpError(400, "budget must be an object or null");
  const b = v as Record<string, unknown>;
  const period = b.period === undefined ? "total" : b.period;
  if (period !== "total" && period !== "month") {
    throw new HttpError(400, "budget.period must be total or month");
  }
  if (b.kind === "hours") {
    const h = b.hours;
    if (typeof h !== "number" || !Number.isFinite(h) || h <= 0 || h > MAX_HOURS) {
      throw new HttpError(400, `budget.hours must be a number between 0 and ${MAX_HOURS}`);
    }
    const seconds = Math.round(h * 3600);
    if (seconds < 1) throw new HttpError(400, "budget.hours is too small");
    return ["hours", seconds, period];
  }
  if (b.kind === "money") {
    const m = b.amount_minor;
    if (typeof m !== "number" || !Number.isInteger(m) || m <= 0 || m > MAX_MINOR) {
      throw new HttpError(400, "budget.amount_minor must be a positive whole number (minor units)");
    }
    return ["money", m, period];
  }
  throw new HttpError(400, "budget.kind must be hours or money");
}

/**
 * The budget as the API shows it. A money budget's amount is left out for callers who
 * may not see money (the kind and period stay, they reveal no amount).
 */
export function budgetOf(row: BudgetColumns, who: Identity): BudgetSetting | null {
  if (!row.budget_kind || row.budget_amount === null) return null;
  const period = row.budget_period === "month" ? "month" : "total";
  if (row.budget_kind === "hours") {
    return { kind: "hours", period, hours: Math.round((row.budget_amount / 3600) * 100) / 100 };
  }
  return who.seesMoney
    ? { kind: "money", period, amount_minor: row.budget_amount }
    : { kind: "money", period };
}

/** Replaces the three raw columns of a row with its `budget`. */
export function withBudget<T extends BudgetColumns>(
  row: T,
  who: Identity,
): Omit<T, keyof BudgetColumns> & { budget: BudgetSetting | null } {
  const { budget_kind, budget_amount, budget_period, ...rest } = row;
  return { ...rest, budget: budgetOf({ budget_kind, budget_amount, budget_period }, who) };
}
