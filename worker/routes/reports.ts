import type { Env } from "../env.ts";
import type { MoneyAmount, ReportResponse, ReportRow } from "../../shared/types.ts";
import type { Identity } from "../auth.ts";
import { json } from "../util.ts";
import { autoStopExpired } from "../lib/autostop.ts";
import { ownHoursOnly, redactMoney, visibleBoards } from "../permissions.ts";
import { budgetStatuses } from "../lib/budget.ts";
import { requirePlan } from "../plan.ts";
import { teamActivityEnabled } from "../lib/flags.ts";
import { deduplicateEntries, type DeduplicatedResult } from "../lib/timeOverlap.ts";
import { BY_LOGIN, BY_LOGIN_MAX_DAYS, BY_LOGIN_WHERE, periodWindow } from "./timesheet.ts";

// GET /api/reports?start=&end=&tzOffset=&client_id= (client_id: an id, or "none").
// Finished time of everyone in the account on the boards the caller may see, summed
// per client, per board and per person: total, billable (a rate above 0 on a client that is not a
// personal project) and money per currency; plus every budget the caller may see and
// how much of it is used (lib/budget.ts budgetStatuses, shared with the budget alert
// emails of lib/budgetAlerts.ts). Money goes through redactMoney; money budgets are left out
// for callers who may not see money.
//
// Overlapping entries by the same user within the same client are merged into their
// union (so parallel tasks for one client are not double-billed), while different
// clients (and different users) are summed independently.

interface Row {
  started_at: string;
  ended_at: string;
  duration_seconds: number;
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

function amountsFromMap(rateSeconds: Map<string, number>): MoneyAmount[] {
  return [...rateSeconds.entries()]
    .map(([currency, rs]) => ({ currency, amount_minor: Math.round(rs / 3600) }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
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
    `SELECT te.started_at AS started_at, te.ended_at AS ended_at,
            te.duration_seconds AS duration_seconds, te.user_id AS user_id,
            b.id AS board_id, b.name AS board_name,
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

  const total = deduplicateEntries(results, (r) => `${r.user_id}\0${r.client_id ?? ""}`);

  const clientGroups = new Map<string, { row: Row; rows: Row[] }>();
  const boardGroups = new Map<string, { row: Row; rows: Row[] }>();
  const personGroups = new Map<string, Row[]>();

  for (const r of results) {
    let pl = personGroups.get(r.user_id);
    if (!pl) {
      pl = [];
      personGroups.set(r.user_id, pl);
    }
    pl.push(r);

    const ck = r.client_id ?? "";
    let cg = clientGroups.get(ck);
    if (!cg) {
      cg = { row: r, rows: [] };
      clientGroups.set(ck, cg);
    }
    cg.rows.push(r);

    let bg = boardGroups.get(r.board_id);
    if (!bg) {
      bg = { row: r, rows: [] };
      boardGroups.set(r.board_id, bg);
    }
    bg.rows.push(r);
  }

  const bySecs = (a: ReportRow, b: ReportRow) => b.seconds - a.seconds || a.name.localeCompare(b.name);
  const clients: ReportRow[] = [...clientGroups.values()]
    .map(({ row, rows }) => {
      const d = deduplicateEntries(rows, (r) => r.user_id);
      return {
        id: row.client_id,
        name: row.client_name ?? "No client",
        color: row.client_color,
        is_personal: row.is_personal === 1,
        seconds: d.seconds,
        ...(d.overlapSeconds > 0 ? { overlap_seconds: d.overlapSeconds } : {}),
        billable_seconds: d.billableSeconds,
        amounts: amountsFromMap(d.rateSecondsByCurrency),
      };
    })
    .sort(bySecs);

  const boards: ReportRow[] = [...boardGroups.values()]
    .map(({ row, rows }) => {
      const d = deduplicateEntries(rows, (r) => r.user_id);
      return {
        id: row.board_id,
        name: row.board_name,
        client_id: row.client_id,
        seconds: d.seconds,
        ...(d.overlapSeconds > 0 ? { overlap_seconds: d.overlapSeconds } : {}),
        billable_seconds: d.billableSeconds,
        amounts: amountsFromMap(d.rateSecondsByCurrency),
      };
    })
    .sort(bySecs);

  const byPerson = new Map<string, DeduplicatedResult>();
  for (const [uid, rows] of personGroups) {
    byPerson.set(uid, deduplicateEntries(rows, (r) => r.client_id ?? ""));
  }
  const people = await peopleRows(env, who, byPerson, bySecs);

  const report: ReportResponse = {
    start,
    end,
    totals: {
      seconds: total.seconds,
      ...(total.overlapSeconds > 0 ? { overlap_seconds: total.overlapSeconds } : {}),
      billable_seconds: total.billableSeconds,
      amounts: amountsFromMap(total.rateSecondsByCurrency),
    },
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
  byPerson: Map<string, DeduplicatedResult>,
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
      const d = byPerson.get(u.id);
      return {
        id: u.id,
        name: u.display_name || u.email,
        seconds: d?.seconds ?? 0,
        ...(d && d.overlapSeconds > 0 ? { overlap_seconds: d.overlapSeconds } : {}),
        billable_seconds: d?.billableSeconds ?? 0,
        amounts: d ? amountsFromMap(d.rateSecondsByCurrency) : [],
      };
    })
    .sort(bySecs);
}

/** GET /api/reports */
export async function getReport(url: URL, who: Identity, env: Env): Promise<Response> {
  return json(await computeReport(url, who, env));
}
