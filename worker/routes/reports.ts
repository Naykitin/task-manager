import type { Env } from "../env.ts";
import type { BudgetStatus, ReportResponse, ReportRow } from "../../shared/types.ts";
import type { Identity } from "../auth.ts";
import { json } from "../util.ts";
import { autoStopExpired } from "../lib/autostop.ts";
import { isNarrowed, ownHoursOnly, redactMoney, visibleBoards } from "../permissions.ts";
import { requirePlan } from "../plan.ts";
import { teamActivityEnabled } from "../lib/flags.ts";
import { BY_LOGIN, BY_LOGIN_MAX_DAYS, BY_LOGIN_WHERE, Money, periodWindow } from "./timesheet.ts";

// GET /api/reports?start=&end=&tzOffset=&client_id= (client_id: an id, or "none").
// Finished time of everyone in the account on the boards the caller may see, summed
// per client, per board and per person: total, billable (a rate above 0 on a client that is not a
// personal project) and money per currency; plus every budget the caller may see and
// how much of it is used. Money goes through redactMoney; money budgets are left out
// for callers who may not see money.

interface Row {
  secs: number;
  user_id: string;
  board_id: string;
  board_name: string;
  client_id: string | null;
  client_name: string | null;
  client_color: string | null;
  is_personal: number | null;
  rate_minor: number | null;
  currency: string | null;
}

class Acc {
  seconds = 0;
  billable = 0;
  money = new Money();
  add(r: Row) {
    this.seconds += r.secs;
    const billable = (r.rate_minor ?? 0) > 0 && r.is_personal !== 1;
    if (billable) {
      this.billable += r.secs;
      this.money.add(r.secs, r.rate_minor, r.currency);
    }
  }
}

/** Same rate rule as the Timesheet: the entry's snapshot, else the client's current rate. */
const RATE_SQL = `COALESCE(te.rate_minor, cl.rate_minor) AS rate_minor,
            CASE WHEN te.rate_minor IS NOT NULL THEN te.currency
                 WHEN cl.rate_minor IS NOT NULL THEN cl.currency END AS currency`;

export async function computeReport(url: URL, who: Identity, env: Env): Promise<ReportResponse> {
  requirePlan(who, "reports");
  await autoStopExpired(env, who.actorId, who.autoStopHours);
  const { start, end, tzOffsetMin, startBoundary, endBoundary } = periodWindow(url);
  const vis = visibleBoards(who, "b");
  const clientFilter = url.searchParams.get("client_id");
  const binds: unknown[] = [...vis.binds, startBoundary, endBoundary];
  let clientSql = "";
  if (clientFilter === "none") clientSql = "AND b.client_id IS NULL";
  else if (clientFilter) {
    clientSql = "AND b.client_id = ?";
    binds.push(clientFilter);
  }
  if (ownHoursOnly(who)) {
    clientSql += " AND te.user_id = ?";
    binds.push(who.actorId);
  }

  // Logins first for ranges up to ~3 months (see BY_LOGIN in timesheet.ts); the Reminders
  // budget check asks for today and read ~8.7k rows on a big account.
  const byLogin = (Date.parse(endBoundary) - Date.parse(startBoundary)) / 86_400_000 <= BY_LOGIN_MAX_DAYS;
  const { results } = await env.DB.prepare(
    `SELECT te.duration_seconds AS secs, te.user_id AS user_id, b.id AS board_id, b.name AS board_name,
            cl.id AS client_id, cl.name AS client_name, cl.color AS client_color,
            cl.is_personal AS is_personal, ${RATE_SQL}
       ${byLogin ? BY_LOGIN : "FROM time_entries te"}
       JOIN tasks t   ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b  ON b.id = c.board_id
       LEFT JOIN clients cl ON cl.id = b.client_id
      WHERE ${vis.sql}
        AND te.ended_at IS NOT NULL
        AND te.started_at >= ? AND te.started_at < ?
        ${clientSql}
        ${byLogin ? BY_LOGIN_WHERE : ""}`,
  )
    .bind(...binds, ...(byLogin ? [who.accountId, who.accountId] : []))
    .all<Row>();

  const total = new Acc();
  const byClient = new Map<string, { row: Row; acc: Acc }>();
  const byBoard = new Map<string, { row: Row; acc: Acc }>();
  const byPerson = new Map<string, Acc>();
  for (const r of results) {
    total.add(r);
    if (!byPerson.has(r.user_id)) byPerson.set(r.user_id, new Acc());
    byPerson.get(r.user_id)!.add(r);
    const ck = r.client_id ?? "";
    if (!byClient.has(ck)) byClient.set(ck, { row: r, acc: new Acc() });
    byClient.get(ck)!.acc.add(r);
    if (!byBoard.has(r.board_id)) byBoard.set(r.board_id, { row: r, acc: new Acc() });
    byBoard.get(r.board_id)!.acc.add(r);
  }
  const bySecs = (a: ReportRow, b: ReportRow) => b.seconds - a.seconds || a.name.localeCompare(b.name);
  const clients: ReportRow[] = [...byClient.values()]
    .map(({ row, acc }) => ({
      id: row.client_id,
      name: row.client_name ?? "No client",
      color: row.client_color,
      is_personal: row.is_personal === 1,
      seconds: acc.seconds,
      billable_seconds: acc.billable,
      amounts: acc.money.amounts(),
    }))
    .sort(bySecs);
  const boards: ReportRow[] = [...byBoard.values()]
    .map(({ row, acc }) => ({
      id: row.board_id,
      name: row.board_name,
      client_id: row.client_id,
      seconds: acc.seconds,
      billable_seconds: acc.billable,
      amounts: acc.money.amounts(),
    }))
    .sort(bySecs);

  const people = await peopleRows(env, who, byPerson, bySecs);

  const report: ReportResponse = {
    start,
    end,
    totals: { seconds: total.seconds, billable_seconds: total.billable, amounts: total.money.amounts() },
    clients,
    boards,
    people,
    budgets: await budgetStatuses(env, who, clientFilter, tzOffsetMin),
  };
  // Billable time tells which clients have a rate: part of money, like the amounts.
  if (!who.seesMoney) {
    delete report.totals.billable_seconds;
    for (const r of [...report.clients, ...report.boards, ...report.people]) delete r.billable_seconds;
  }
  return redactMoney(who, report);
}

/**
 * Time per login of the account, for the "People" grouping. Empty for viewers (they
 * never see who tracked what), for members while the owner has switched
 * members_see_activity off, and when the account has one login (the UI then shows
 * no People at all). The rows are already limited to boards the caller may see.
 */
async function peopleRows(
  env: Env,
  who: Identity,
  byPerson: Map<string, Acc>,
  bySecs: (a: ReportRow, b: ReportRow) => number,
): Promise<ReportRow[]> {
  if (!teamActivityEnabled(env) || !who.seesActivity) return [];
  const { results: users } = await env.DB.prepare(
    `SELECT id, email, display_name FROM users WHERE (id = ?1 OR account_id = ?1) AND (?2 = 1 OR account_id IS NULL OR COALESCE(role, 'viewer') <> 'viewer')`,
  )
    .bind(who.accountId, who.role === "owner" ? 1 : 0)
    .all<{ id: string; email: string; display_name: string | null }>();
  if (users.length < 2) return [];
  return users
    .map((u) => {
      const acc = byPerson.get(u.id);
      return {
        id: u.id,
        name: u.display_name || u.email,
        seconds: acc?.seconds ?? 0,
        billable_seconds: acc?.billable ?? 0,
        amounts: acc?.money.amounts() ?? [],
      };
    })
    .sort(bySecs);
}

const MAX_BUDGETS = 100;

/** First moment of the current local month, as a UTC ISO string. */
export function monthStart(tzOffsetMin: number): string {
  const local = new Date(Date.now() + tzOffsetMin * 60_000);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - tzOffsetMin * 60_000).toISOString();
}

/**
 * Every budget on a client or board the caller may see, with what is used of it: all
 * time, or since the start of this month. Spending is counted on the boards the caller
 * may see only, so a private board's time never shows through a client's budget.
 */
async function budgetStatuses(
  env: Env,
  who: Identity,
  clientFilter: string | null,
  tzOffsetMin: number,
): Promise<BudgetStatus[]> {
  const vis = visibleBoards(who, "b");
  const since = monthStart(tzOffsetMin);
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
          AND (NOT ? OR c.id IN (SELECT vc.client_id FROM viewer_clients vc WHERE vc.user_id = ?))`,
    )
      .bind(who.accountId, filterClient, filterClient, isNarrowed(who) ? 1 : 0, who.actorId)
      .all<{ id: string; name: string; kind: "hours" | "money"; amount: number; period: "total" | "month"; currency: string }>();
    for (const c of vc.results) targets.push({ scope: "client", id: c.id, name: c.name, client_id: c.id, kind: c.kind, amount: c.amount, period: c.period, currency: c.currency });
  }
  const filterSql = clientFilter === "none" ? "AND b.client_id IS NULL" : filterClient ? "AND b.client_id = ?" : "";
  const vb = await env.DB.prepare(
    `SELECT b.id, b.name, b.client_id, b.budget_kind AS kind, b.budget_amount AS amount, b.budget_period AS period, cl.currency
       FROM boards b LEFT JOIN clients cl ON cl.id = b.client_id
      WHERE ${vis.sql} AND b.budget_kind IS NOT NULL ${filterSql}`,
  )
    .bind(...vis.binds, ...(filterClient ? [filterClient] : []))
    .all<{ id: string; name: string; client_id: string | null; kind: "hours" | "money"; amount: number; period: "total" | "month"; currency: string | null }>();
  for (const b of vb.results) targets.push({ scope: "board", ...b });

  const out: BudgetStatus[] = [];
  // One query per budget: keep it bounded (D1 has a per-request query limit).
  for (const t of targets.slice(0, MAX_BUDGETS)) {
    if (t.kind === "money" && (!who.seesMoney || !t.currency)) continue;
    const where = t.scope === "client" ? "b.client_id = ?" : "b.id = ?";
    const fromSql = t.period === "month" ? "AND te.started_at >= ?" : "";
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(te.duration_seconds), 0) AS secs,
              COALESCE(SUM(CASE WHEN rate_currency = ? THEN te.duration_seconds * rate END), 0) AS rate_secs
         FROM (SELECT te.duration_seconds, te.started_at,
                      COALESCE(te.rate_minor, cl.rate_minor) AS rate,
                      CASE WHEN te.rate_minor IS NOT NULL THEN te.currency ELSE cl.currency END AS rate_currency
                 FROM time_entries te
                 JOIN tasks t ON t.id = te.task_id
                 JOIN columns c ON c.id = t.column_id
                 JOIN boards b ON b.id = c.board_id
                 LEFT JOIN clients cl ON cl.id = b.client_id
                WHERE ${vis.sql} AND ${where} AND te.ended_at IS NOT NULL ${fromSql}) te`,
    )
      .bind(t.currency, ...vis.binds, t.id, ...(t.period === "month" ? [since] : []))
      .first<{ secs: number; rate_secs: number }>();
    const spent = t.kind === "hours" ? (row?.secs ?? 0) : Math.round((row?.rate_secs ?? 0) / 3600);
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

/** GET /api/reports */
export async function getReport(url: URL, who: Identity, env: Env): Promise<Response> {
  return json(await computeReport(url, who, env));
}
