import type { BudgetSetting, BudgetStatus } from "../../shared/types.ts";
import type { Env } from "../env.ts";
import type { Identity } from "../auth.ts";
import { isNarrowed, visibleBoards } from "../permissions.ts";
import { HttpError } from "../util.ts";
import { deduplicateEntries } from "./timeOverlap.ts";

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

/**
 * The `alsoSet` of a budget write (lib/editConflict.ts): clears the alert records of
 * lib/budgetAlerts.ts when the stored budget really changes (kind, amount or period), in
 * the same UPDATE, so a changed budget is alerted afresh; writing the same budget again
 * keeps them (no second email for it).
 */
export function resetBudgetAlerts(values: readonly [string | null, number | null, string | null]): { sql: string; binds: unknown[] } {
  const same = "budget_kind IS ? AND budget_amount IS ? AND budget_period IS ?";
  return {
    sql: `budget_alert_80 = CASE WHEN ${same} THEN budget_alert_80 END, budget_alert_100 = CASE WHEN ${same} THEN budget_alert_100 END`,
    binds: [...values, ...values],
  };
}

const MAX_BUDGETS = 100;

/** First moment of the current local month, as a UTC ISO string. */
export function monthStart(tzOffsetMin: number, now = Date.now()): string {
  const local = new Date(now + tzOffsetMin * 60_000);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - tzOffsetMin * 60_000).toISOString();
}

/**
 * Every budget on a client or board the caller may see, with what is used of it: all
 * time, or since the start of this month (local to tzOffsetMin). Spending is counted on
 * the boards the caller may see only, so a private board's time never shows through a
 * client's budget. The one place that counts budgets: Reports, get_report, the in-app
 * alerts (through the report) and the budget alert emails (lib/budgetAlerts.ts, as the
 * owner, in UTC) all read it.
 *
 * Budgets are taken in a stable order (clients by id, then boards by id). Without `page`
 * the first MAX_BUDGETS are counted (the report); with `page` exactly that slice of the
 * whole list, without the cap (the cron pages through an account across runs).
 */
export async function budgetStatuses(
  env: Env,
  who: Identity,
  clientFilter: string | null,
  tzOffsetMin: number,
  now = Date.now(),
  page?: { offset: number; limit: number },
): Promise<BudgetStatus[]> {
  const vis = visibleBoards(who, "b");
  const since = monthStart(tzOffsetMin, now);
  const filterClient = clientFilter && clientFilter !== "none" ? clientFilter : null;

  type Target = {
    scope: "client" | "board";
    id: string;
    name: string;
    client_id: string | null;
    kind: "hours" | "money";
    amount: number;
    period: "total" | "month";
    currency: string | null;
  };
  const targets: Target[] = [];
  if (clientFilter !== "none") {
    const vc = await env.DB.prepare(
      `SELECT c.id, c.name, c.budget_kind AS kind, c.budget_amount AS amount, c.budget_period AS period, c.currency
         FROM clients c
        WHERE c.user_id = ? AND c.budget_kind IS NOT NULL
          AND (? IS NULL OR c.id = ?)
          AND (NOT ? OR c.id IN (SELECT vc.client_id FROM viewer_clients vc WHERE vc.user_id = ?))
        ORDER BY c.id`,
    )
      .bind(who.accountId, filterClient, filterClient, isNarrowed(who) ? 1 : 0, who.actorId)
      .all<{ id: string; name: string; kind: "hours" | "money"; amount: number; period: "total" | "month"; currency: string }>();
    for (const c of vc.results) targets.push({ scope: "client", id: c.id, name: c.name, client_id: c.id, kind: c.kind, amount: c.amount, period: c.period, currency: c.currency });
  }
  const filterSql = clientFilter === "none" ? "AND b.client_id IS NULL" : filterClient ? "AND b.client_id = ?" : "";
  const vb = await env.DB.prepare(
    `SELECT b.id, b.name, b.client_id, b.budget_kind AS kind, b.budget_amount AS amount, b.budget_period AS period, cl.currency
       FROM boards b LEFT JOIN clients cl ON cl.id = b.client_id
      WHERE ${vis.sql} AND b.budget_kind IS NOT NULL ${filterSql}
      ORDER BY b.id`,
  )
    .bind(...vis.binds, ...(filterClient ? [filterClient] : []))
    .all<{ id: string; name: string; client_id: string | null; kind: "hours" | "money"; amount: number; period: "total" | "month"; currency: string | null }>();
  for (const b of vb.results) targets.push({ scope: "board", ...b });

  const out: BudgetStatus[] = [];
  // One query per budget: keep it bounded (D1 has a per-request query limit).
  const slice = page ? targets.slice(page.offset, page.offset + page.limit) : targets.slice(0, MAX_BUDGETS);
  for (const t of slice) {
    if (t.kind === "money" && (!who.seesMoney || !t.currency)) continue;
    const where = t.scope === "client" ? "b.client_id = ?" : "b.id = ?";
    const isMonth = t.period === "month";
    const fromSql = isMonth ? "AND te.started_at >= ?" : "";
    // For monthly budgets, walk account logins via idx_time_entries_user_started (BY_LOGIN)
    // instead of scanning all historical tasks of the board/client.
    const { results: entries } = await env.DB.prepare(
      `SELECT te.user_id, te.started_at, te.ended_at, te.duration_seconds,
              COALESCE(te.rate_minor, cl.rate_minor) AS rate_minor,
              CASE WHEN te.rate_minor IS NOT NULL THEN te.currency ELSE cl.currency END AS currency
         ${isMonth ? "FROM users u CROSS JOIN time_entries te ON te.user_id = u.id" : "FROM time_entries te"}
         JOIN tasks t ON t.id = te.task_id
         JOIN columns c ON c.id = t.column_id
         JOIN boards b ON b.id = c.board_id
         LEFT JOIN clients cl ON cl.id = b.client_id
        WHERE ${vis.sql} AND ${where} AND te.ended_at IS NOT NULL ${fromSql}
          ${isMonth ? "AND (u.id = ? OR u.account_id = ?)" : ""}`,
    )
      .bind(...vis.binds, t.id, ...(isMonth ? [since, who.accountId, who.accountId] : []))
      .all<{
        user_id: string;
        started_at: string;
        ended_at: string;
        duration_seconds: number;
        rate_minor: number | null;
        currency: string | null;
      }>();
    const dedup = deduplicateEntries(
      entries,
      (e) => e.user_id,
      (e) => e.currency === t.currency && e.rate_minor != null,
    );
    const rateSecs = t.currency ? (dedup.rateSecondsByCurrency.get(t.currency) ?? 0) : 0;
    const spent = t.kind === "hours" ? dedup.seconds : Math.round(rateSecs / 3600);
    out.push({
      scope: t.scope,
      id: t.id,
      name: t.name,
      client_id: t.client_id,
      kind: t.kind,
      period: t.period,
      limit: t.amount,
      spent,
      ...(t.kind === "money" ? { currency: t.currency! } : {}),
      ratio: Math.round((spent / t.amount) * 1000) / 1000,
    });
  }
  return out.sort((a, b) => b.ratio - a.ratio);
}
