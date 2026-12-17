import type { Env } from "../env.ts";
import { teamActivityEnabled } from "../lib/flags.ts";
import type {
  MoneyAmount,
  TimesheetClientTotal,
  TimesheetDay,
  TimesheetParallelGroup,
  TimesheetPerson,
  TimesheetResponse,
  TimesheetTaskRow,
} from "../../shared/types.ts";
import { HttpError, json } from "../util.ts";
import { autoStopExpired } from "../lib/autostop.ts";
import { csvCell } from "../lib/csv.ts";
import { clusterIntervals, deduplicatedRunningSeconds, deduplicateEntries } from "../lib/timeOverlap.ts";
import type { Identity } from "../auth.ts";
import { ownHoursOnly, redactMoney, visibleBoards } from "../permissions.ts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface CompletedRow {
  started_at: string;
  ended_at: string;
  duration_seconds: number;
  task_id: string;
  task_title: string;
  board_id: string;
  board_name: string;
  client_id: string | null;
  client_name: string | null;
  client_color: string | null;
  rate_minor: number | null; // snapshot, else the client's current rate
  currency: string | null;
  user_id: string;
}

/**
 * Entries of the account's logins, read login by login through
 * idx_time_entries_user_started (and idx_time_entries_one_running for open ones) instead
 * of walking every task of every board: a one-day timesheet read ~26k rows on a big
 * account. CROSS JOIN pins that order (SQLite never reorders it), so statistics cannot
 * flip the plan into a scan across tenants. The visibleBoards filter stays, so this can
 * only narrow the result: every entry on an account's task belongs to one of its logins
 * (removing a member hands their entries to the owner, members.ts).
 * For long ranges the board-first plan reads less (measured: a year 18.7k vs 29.6k).
 */
export const BY_LOGIN = `FROM users u CROSS JOIN time_entries te ON te.user_id = u.id`;
export const BY_LOGIN_WHERE = `AND (u.id = ? OR u.account_id = ?)`;
export const BY_LOGIN_MAX_DAYS = 92;

/**
 * The ?start=&end=&tzOffset= of a report: an inclusive local date range turned into a
 * [startBoundary, endBoundary) UTC window. tzOffset = minutes to add to UTC to reach
 * local time (the client sends -new Date().getTimezoneOffset()); default UTC.
 */
export function periodWindow(url: URL): {
  start: string;
  end: string;
  tzOffsetMin: number;
  startBoundary: string;
  endBoundary: string;
} {
  const start = url.searchParams.get("start") ?? "";
  const end = url.searchParams.get("end") ?? "";
  if (!DATE_RE.test(start) || !DATE_RE.test(end)) {
    throw new HttpError(400, "start and end must be YYYY-MM-DD");
  }
  if (start > end) throw new HttpError(400, "start must be on or before end");
  // Real offsets lie within -12h..+14h; clamp so a junk value cannot break the date maths.
  const tzOffsetMin = Math.max(-840, Math.min(840, Number(url.searchParams.get("tzOffset") ?? "0") || 0));
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ey, em, ed] = end.split("-").map(Number);
  const startBoundary = new Date(Date.UTC(sy, sm - 1, sd) - tzOffsetMin * 60_000).toISOString();
  const endBoundary = new Date(Date.UTC(ey, em - 1, ed) + 24 * 3600_000 - tzOffsetMin * 60_000).toISOString();
  return { start, end, tzOffsetMin, startBoundary, endBoundary };
}

/** Accumulates rate x seconds per currency; rounded to minor units once, at the end. */
export class Money {
  private rateSeconds = new Map<string, number>();
  add(secs: number, rate: number | null, currency: string | null) {
    if (rate === null || !currency) return;
    this.rateSeconds.set(currency, (this.rateSeconds.get(currency) ?? 0) + secs * rate);
  }
  amounts(): MoneyAmount[] {
    return [...this.rateSeconds.entries()]
      .map(([currency, rs]) => ({ currency, amount_minor: Math.round(rs / 3600) }))
      .sort((a, b) => a.currency.localeCompare(b.currency));
  }
}

/** Local YYYY-MM-DD for an ISO timestamp, shifted by tzOffset minutes. */
function localDate(iso: string, tzOffsetMin: number): string {
  const shifted = new Date(new Date(iso).getTime() + tzOffsetMin * 60_000);
  return shifted.toISOString().slice(0, 10);
}

/**
 * Time of EVERY member of the account, on the boards the caller can see
 * (viewers: only their clients). Money is stripped for callers who may not see it.
 */
async function computeTimesheet(
  url: URL,
  who: Identity,
  env: Env,
): Promise<TimesheetResponse> {
  await autoStopExpired(env, who.actorId, who.autoStopHours);
  const { start, end, tzOffsetMin, startBoundary, endBoundary } = periodWindow(url);

  // Optional client filter: a client id, or "none" for boards without a client.
  const clientFilter = url.searchParams.get("client_id");
  let clientSql = "";
  const vis = visibleBoards(who, "b");
  const binds: unknown[] = [...vis.binds, startBoundary, endBoundary];
  if (clientFilter === "none") {
    clientSql = "AND b.client_id IS NULL";
  } else if (clientFilter) {
    clientSql = "AND b.client_id = ?";
    binds.push(clientFilter);
  }

  // Optional person filter (a user id of this account). The account join below
  // (b.user_id = accountId) already keeps it from reaching anyone else's data.
  const baseBinds = [...binds]; // all but the person filter, for the per-person totals
  // No person filter for viewers, or for members while the owner hides colleagues' activity.
  const personFilter = ownHoursOnly(who) ? who.actorId : who.seesActivity ? url.searchParams.get("user_id") : null;
  let personSql = "";
  if (personFilter) {
    personSql = "AND te.user_id = ?";
    binds.push(personFilter);
  }

  const byLogin = (Date.parse(endBoundary) - Date.parse(startBoundary)) / 86_400_000 <= BY_LOGIN_MAX_DAYS;
  const { results } = await env.DB.prepare(
    `SELECT te.started_at        AS started_at,
            te.ended_at          AS ended_at,
            te.duration_seconds  AS duration_seconds,
            t.id                 AS task_id,
            t.title              AS task_title,
            b.id                 AS board_id,
            b.name               AS board_name,
            cl.id                AS client_id,
            cl.name              AS client_name,
            cl.color             AS client_color,
            COALESCE(te.rate_minor, cl.rate_minor) AS rate_minor,
            CASE WHEN te.rate_minor IS NOT NULL THEN te.currency
                 WHEN cl.rate_minor IS NOT NULL THEN cl.currency END AS currency,
            te.user_id           AS user_id
       ${byLogin ? BY_LOGIN : "FROM time_entries te"}
       JOIN tasks t   ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b  ON b.id = c.board_id
       LEFT JOIN clients cl ON cl.id = b.client_id
      WHERE ${vis.sql}
        AND te.ended_at IS NOT NULL
        AND te.started_at >= ?
        AND te.started_at <  ?
        ${clientSql}
        ${personSql}
        ${byLogin ? BY_LOGIN_WHERE : ""}
      ORDER BY te.started_at ASC`,
  )
    .bind(...binds, ...(byLogin ? [who.accountId, who.accountId] : []))
    .all<CompletedRow>();

  // Timesheet money counts any entry with a rate (matching previous behavior, regardless of is_personal).
  const hasRate = (r: CompletedRow) => r.rate_minor != null && r.currency != null;
  const amountsOf = (m: Map<string, number>): MoneyAmount[] =>
    [...m.entries()]
      .map(([currency, rs]) => ({ currency, amount_minor: Math.round(rs / 3600) }))
      .sort((a, b) => a.currency.localeCompare(b.currency));

  const totalDedup = deduplicateEntries(results, (r) => `${r.user_id}\0${r.client_id ?? ""}`, hasRate);

  // day -> rows on that day (plus per-task map)
  const dayRowsMap = new Map<string, CompletedRow[]>();
  const boardRowsMap = new Map<string, { name: string; rows: CompletedRow[] }>();
  const taskTotals = new Map<
    string,
    { title: string; board_id: string; board_name: string; secs: number }
  >();
  const clientRowsMap = new Map<
    string,
    { id: string | null; name: string; color: string | null; rows: CompletedRow[] }
  >();

  for (const r of results) {
    const secs = r.duration_seconds ?? 0;
    const ck = r.client_id ?? "";
    let cg = clientRowsMap.get(ck);
    if (!cg) {
      cg = {
        id: r.client_id,
        name: r.client_name ?? "No client",
        color: r.client_color,
        rows: [],
      };
      clientRowsMap.set(ck, cg);
    }
    cg.rows.push(r);

    const day = localDate(r.started_at, tzOffsetMin);
    let dr = dayRowsMap.get(day);
    if (!dr) {
      dr = [];
      dayRowsMap.set(day, dr);
    }
    dr.push(r);

    let bg = boardRowsMap.get(r.board_id);
    if (!bg) {
      bg = { name: r.board_name, rows: [] };
      boardRowsMap.set(r.board_id, bg);
    }
    bg.rows.push(r);

    const tt = taskTotals.get(r.task_id);
    if (tt) tt.secs += secs;
    else
      taskTotals.set(r.task_id, {
        title: r.task_title,
        board_id: r.board_id,
        board_name: r.board_name,
        secs,
      });
  }

  // Cluster across the whole period per (user_id, client_id) so midnight-crossing overlaps
  // stay merged and sum(day.total_seconds) === totalDedup.seconds always holds.
  const periodByUserClient = new Map<string, CompletedRow[]>();
  for (const r of results) {
    const k = `${r.user_id}\0${r.client_id ?? ""}`;
    let list = periodByUserClient.get(k);
    if (!list) {
      list = [];
      periodByUserClient.set(k, list);
    }
    list.push(r);
  }

  const dayTotalsMap = new Map<string, number>();
  const dayParallelMap = new Map<string, TimesheetParallelGroup[]>();
  const showSessionTimes = who.role !== "viewer";

  for (const list of periodByUserClient.values()) {
    for (const cluster of clusterIntervals(list)) {
      const clusterDay = localDate(new Date(cluster.startMs).toISOString(), tzOffsetMin);
      dayTotalsMap.set(clusterDay, (dayTotalsMap.get(clusterDay) ?? 0) + cluster.seconds);
      if (cluster.entries.length >= 2) {
        const groupTasks = new Map<string, TimesheetTaskRow>();
        for (const e of cluster.entries) {
          const ex = groupTasks.get(e.task_id);
          if (ex) ex.duration_seconds += e.duration_seconds ?? 0;
          else {
            groupTasks.set(e.task_id, {
              task_id: e.task_id,
              task_title: e.task_title,
              board_id: e.board_id,
              board_name: e.board_name,
              client_name: e.client_name,
              duration_seconds: e.duration_seconds ?? 0,
            });
          }
        }
        if (groupTasks.size >= 2) {
          const first = cluster.entries[0];
          const group: TimesheetParallelGroup = {
            client_id: first.client_id,
            client_name: first.client_name ?? "No client",
            ...(showSessionTimes
              ? {
                  started_at: new Date(cluster.startMs).toISOString(),
                  ended_at: new Date(cluster.endMs).toISOString(),
                }
              : {}),
            duration_seconds: cluster.seconds,
            tasks: [...groupTasks.values()].sort((a, b) => b.duration_seconds - a.duration_seconds),
          };
          let groups = dayParallelMap.get(clusterDay);
          if (!groups) {
            groups = [];
            dayParallelMap.set(clusterDay, groups);
          }
          groups.push(group);
        }
      }
    }
  }

  const allDayKeys = new Set([...dayRowsMap.keys(), ...dayTotalsMap.keys()]);
  const days: TimesheetDay[] = [...allDayKeys]
    .sort((a, b) => a.localeCompare(b))
    .map((date) => {
      const rows = dayRowsMap.get(date) ?? [];
      const taskMap = new Map<string, TimesheetTaskRow>();
      for (const r of rows) {
        const secs = r.duration_seconds ?? 0;
        const existing = taskMap.get(r.task_id);
        if (existing) existing.duration_seconds += secs;
        else {
          taskMap.set(r.task_id, {
            task_id: r.task_id,
            task_title: r.task_title,
            board_id: r.board_id,
            board_name: r.board_name,
            client_name: r.client_name,
            duration_seconds: secs,
          });
        }
      }
      const taskRows = [...taskMap.values()].sort(
        (a, b) => b.duration_seconds - a.duration_seconds,
      );
      const parallelGroups = (dayParallelMap.get(date) ?? []).sort((a, b) =>
        (a.started_at ?? "").localeCompare(b.started_at ?? ""),
      );

      return {
        date,
        total_seconds: dayTotalsMap.get(date) ?? 0,
        tasks: taskRows,
        ...(parallelGroups.length > 0 ? { parallel_groups: parallelGroups } : {}),
      };
    });

  // Per-person totals for the same period and client filter (not narrowed by the
  // person filter, so the list stays complete). Empty when the account has one
  // person: the UI then shows no Person controls at all.
  const accountUsers = await env.DB.prepare(
    // Viewers (often the owner's clients) are listed to the owner only: they track no
    // time, and a member has no business with their email addresses.
    `SELECT id, email, display_name FROM users WHERE (id = ?1 OR account_id = ?1) AND (?2 = 1 OR account_id IS NULL OR COALESCE(role, 'viewer') <> 'viewer')
      ORDER BY (id = ?1) DESC, created_at ASC`,
  )
    .bind(who.accountId, who.role === "owner" ? 1 : 0)
    .all<{ id: string; email: string; display_name: string | null }>();
  let people: TimesheetPerson[] = [];
  if (who.seesActivity && accountUsers.results.length > 1) {
    const personEntries = !personFilter
      ? results
      : (
          await env.DB.prepare(
            `SELECT te.user_id AS user_id, b.client_id AS client_id,
                    te.started_at AS started_at, te.ended_at AS ended_at,
                    te.duration_seconds AS duration_seconds
               ${byLogin ? BY_LOGIN : "FROM time_entries te"}
               JOIN tasks t   ON t.id = te.task_id
               JOIN columns c ON c.id = t.column_id
               JOIN boards b  ON b.id = c.board_id
              WHERE ${vis.sql}
                AND te.ended_at IS NOT NULL
                AND te.started_at >= ?
                AND te.started_at <  ?
                ${clientSql}
                ${byLogin ? BY_LOGIN_WHERE : ""}`,
          )
            .bind(...baseBinds, ...(byLogin ? [who.accountId, who.accountId] : []))
            .all<{ user_id: string; client_id: string | null; started_at: string; ended_at: string; duration_seconds: number }>()
        ).results;
    const byUser = new Map<string, typeof personEntries>();
    for (const r of personEntries) {
      let list = byUser.get(r.user_id);
      if (!list) {
        list = [];
        byUser.set(r.user_id, list);
      }
      list.push(r);
    }
    people = accountUsers.results.map((u) => {
      const list = byUser.get(u.id);
      const secs = list ? deduplicateEntries(list, (r) => r.client_id ?? "").seconds : 0;
      return {
        user_id: u.id,
        email: u.email,
        name: u.display_name,
        duration_seconds: secs,
      };
    });
  }

  // Running timers (excluded from total, reported separately): everyone's for the owner,
  // only the caller's own for anyone else.
  // (logins first: a handful of open entries, not every entry of the account)
  const running = await env.DB.prepare(
    `SELECT te.user_id, b.client_id, te.started_at ${BY_LOGIN} AND te.ended_at IS NULL
       JOIN tasks t ON t.id = te.task_id
       JOIN columns c ON c.id = t.column_id
       JOIN boards b ON b.id = c.board_id
      WHERE ${vis.sql} AND (? = 1 OR te.user_id = ?) ${BY_LOGIN_WHERE}`,
  )
    // Colleagues' running timers count for the owner only, while their activity is switched
    // on (lib/flags.ts): with one colleague tracking, the figure would be their elapsed time.
    .bind(...vis.binds, who.role === "owner" && teamActivityEnabled(env) ? 1 : 0, who.actorId, who.accountId, who.accountId)
    .all<{ user_id: string; client_id: string | null; started_at: string }>();
  const inProgress = deduplicatedRunningSeconds(running.results);

  const response: TimesheetResponse = {
    start,
    end,
    total_seconds: totalDedup.seconds,
    in_progress_seconds: inProgress,
    people,
    days,
    by_board: [...boardRowsMap.entries()]
      .map(([board_id, v]) => ({
        board_id,
        board_name: v.name,
        duration_seconds: deduplicateEntries(v.rows, (r) => r.user_id).seconds,
      }))
      .sort((a, b) => b.duration_seconds - a.duration_seconds),
    amounts: amountsOf(totalDedup.rateSecondsByCurrency),
    by_client: [...clientRowsMap.values()]
      .map((c): TimesheetClientTotal => {
        const d = deduplicateEntries(c.rows, (r) => r.user_id, hasRate);
        return {
          client_id: c.id,
          client_name: c.name,
          color: c.color,
          duration_seconds: d.seconds,
          ...(d.overlapSeconds > 0 ? { overlap_seconds: d.overlapSeconds } : {}),
          amounts: amountsOf(d.rateSecondsByCurrency),
        };
      })
      .sort((a, b) => b.duration_seconds - a.duration_seconds),
    by_task: [...taskTotals.entries()]
      .map(([task_id, v]) => ({
        task_id,
        task_title: v.title,
        board_id: v.board_id,
        board_name: v.board_name,
        duration_seconds: v.secs,
      }))
      .sort((a, b) => b.duration_seconds - a.duration_seconds),
  };
  return redactMoney(who, response);
}

export async function getTimesheet(
  url: URL,
  who: Identity,
  env: Env,
): Promise<Response> {
  const data = await computeTimesheet(url, who, env);
  return json(data);
}

function hms(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}

export async function exportTimesheetCsv(
  url: URL,
  who: Identity,
  env: Env,
): Promise<Response> {
  const data = await computeTimesheet(url, who, env);
  const lines: string[] = [
    "date,client,board,task,duration_hms,duration_hours,duration_seconds",
  ];
  let rawTotal = 0;
  for (const day of data.days) {
    for (const t of day.tasks) {
      rawTotal += t.duration_seconds;
      lines.push(
        [
          day.date,
          csvCell(t.client_name ?? ""),
          csvCell(t.board_name),
          csvCell(t.task_title),
          hms(t.duration_seconds),
          (t.duration_seconds / 3600).toFixed(2),
          String(t.duration_seconds),
        ].join(","),
      );
    }
  }
  lines.push("");
  if (rawTotal > data.total_seconds) {
    const overlap = rawTotal - data.total_seconds;
    lines.push(
      `PARALLEL OVERLAP DEDUCTED,,,,-${hms(overlap)},-${(overlap / 3600).toFixed(2)},-${overlap}`,
    );
  }
  lines.push(
    `TOTAL,,,,${hms(data.total_seconds)},${(data.total_seconds / 3600).toFixed(2)},${data.total_seconds}`,
  );
  for (const m of data.amounts ?? []) {
    lines.push(`${csvCell(`AMOUNT ${m.currency}`)},,,,${(m.amount_minor / 100).toFixed(2)}`);
  }

  const csv = lines.join("\n");
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="timesheet_${data.start}_to_${data.end}.csv"`,
    },
  });
}
