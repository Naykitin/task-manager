import { useCallback, useEffect, useRef, useState } from "react";
import type { BudgetStatus, Client, ReportResponse, ReportRow } from "../../shared/types.ts";
import { api } from "../api.ts";
import { useLive } from "../live.ts";
import { usePerms } from "../permissions.ts";
import { useAuth } from "../auth.tsx";
import { formatAmounts, formatHours, formatMoney } from "../format.ts";
import { recall, recallPeriod, remember, rememberPeriod, useRememberedId } from "../remember.ts";
import { PeriodNav } from "./PeriodNav.tsx";
import { Segmented } from "./Segmented.tsx";
import { Raccoon } from "./Raccoon.tsx";

// Reports: the period's total, billable time and money, a share-by-client ring, a
// table by client or board, and every budget with how much of it is used.

/** Hours with a unit, for tiles, the ring and budgets (the table keeps bare numbers under a header). */
const hrs = (seconds: number) => `${formatHours(seconds)} h`;

const FALLBACK = ["#6d8bff", "#2fbf8f", "#e2a03f", "#ef5f6b", "#22c3d6", "#a96df7", "#ec5fa8", "#8bc34a"];

export function Reports() {
  const { canSeeMoney } = usePerms();
  const { user } = useAuth();
  const [initial] = useState(() => recallPeriod("report_period"));
  const [start, setStart] = useState(initial.start);
  const [end, setEnd] = useState(initial.end);
  const [clientId, setClientId] = useRememberedId("report_client");
  const canPickNone = user?.role === "owner" || user?.viewer_scope !== "selected";
  const [clients, setClients] = useState<Client[]>([]);
  const [data, setData] = useState<ReportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [by, setBy] = useState<"clients" | "boards" | "people">(() => recall("report_by", ["clients", "boards", "people"]) ?? "clients");
  const seq = useRef(0);
  const args = useRef({ start, end, clientId });
  args.current = { start, end, clientId };

  const load = useCallback(async (quiet = false) => {
    const mine = ++seq.current;
    const { start: s, end: e, clientId: c } = args.current;
    if (!quiet) setError(null);
    try {
      const res = await api.report(s, e, c);
      if (mine === seq.current) setData(res);
    } catch (err) {
      if (!quiet && mine === seq.current) setError(err instanceof Error ? err.message : "Failed to load the report");
    }
  }, []);

  useLive(() => void load(true), ["time", "board", "account"]); // people's names too
  useEffect(() => {
    void load();
    api
      .listClients()
      .then((r) => {
        setClients(r.clients);
        // A remembered client that is gone (or not visible any more): back to all of them.
        const c = args.current.clientId;
        if (c === "" || (c === "none" && canPickNone) || r.clients.some((x) => x.id === c)) return;
        setClientId("");
        args.current = { ...args.current, clientId: "" };
        void load();
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const total = data?.totals.seconds ?? 0;
  const billable = data?.totals.billable_seconds ?? 0;
  const hasPeople = (data?.people.length ?? 0) > 0;
  const rows = by === "people" && hasPeople ? data?.people ?? [] : by === "boards" ? data?.boards ?? [] : data?.clients ?? [];

  return (
    <div className="report">
      <div className="ts-toolbar">
        <PeriodNav
          start={start}
          end={end}
          onChange={(s, e) => {
            setStart(s);
            setEnd(e);
            rememberPeriod("report_period", s, e);
            args.current = { ...args.current, start: s, end: e };
            void load();
          }}
        />
        <div className="ts-filters">
          <select
            aria-label="Client"
            value={clientId}
            onChange={(e) => {
              setClientId(e.target.value);
              args.current = { ...args.current, clientId: e.target.value };
              void load();
            }}
          >
            <option value="">All clients</option>
            {canPickNone && <option value="none">No client</option>}
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && <div className="banner-error">{error}</div>}

      {data && (
        <>
          <div className="report-tiles">
            <div className="report-tile">
              <span className="report-tile-label">Tracked</span>
              <strong>{hrs(total)}</strong>
              {(data.totals.overlap_seconds ?? 0) > 0 && (
                <span className="muted small">
                  {hrs(data.totals.overlap_seconds!)} parallel overlap merged
                </span>
              )}
            </div>
            {canSeeMoney && (
              <div className="report-tile">
                <span className="report-tile-label">Billable</span>
                <strong>{hrs(billable)}</strong>
                <span className="muted small">{total > 0 ? `${Math.round((billable / total) * 100)}% of the time` : "—"}</span>
              </div>
            )}
            {canSeeMoney && (
              <div className="report-tile">
                <span className="report-tile-label">Earned</span>
                <strong>{formatAmounts(data.totals.amounts) || "—"}</strong>
              </div>
            )}
          </div>

          {data.budgets.length > 0 && (
            <section className="report-section">
              <h3>Budgets</h3>
              <ul className="budget-list">
                {data.budgets.map((b) => (
                  <BudgetRow key={`${b.scope}:${b.id}`} b={b} />
                ))}
              </ul>
            </section>
          )}

          <section className="report-section">
            <div className="report-section-head">
              <h3>Where the time went</h3>
              <Segmented
                label="Group by"
                value={by}
                options={[
                  { id: "clients", label: "Clients" },
                  { id: "boards", label: "Boards" },
                  ...(hasPeople ? [{ id: "people" as const, label: "People" }] : []),
                ]}
                onChange={(v) => {
                  setBy(v);
                  remember("report_by", v);
                }}
              />
            </div>
            {total === 0 ? (
              <div className="empty-block with-mascot">
                <Raccoon pose="clock" size={120} />
                No finished time in this period.
              </div>
            ) : (
              <div className="report-split">
                <Ring rows={rows} total={total} label={`Share of time by ${by === "people" && hasPeople ? "person" : by === "boards" ? "board" : "client"}`} />
                <ReportTable rows={rows} money={canSeeMoney} total={total} />
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function colorOf(row: ReportRow, i: number): string {
  return row.color ?? FALLBACK[i % FALLBACK.length];
}

/** Share of time per client as a ring (inline SVG, no chart library). */
function Ring({ rows, total, label }: { rows: ReportRow[]; total: number; label: string }) {
  const r = 52;
  const c = 2 * Math.PI * r;
  let offset = 0;
  return (
    <svg className="report-ring" viewBox="0 0 140 140" role="img" aria-label={label}>
      <circle cx="70" cy="70" r={r} className="report-ring-track" />
      {rows.map((row, i) => {
        const len = (row.seconds / total) * c;
        const seg = (
          <circle
            key={row.id ?? "none"}
            cx="70"
            cy="70"
            r={r}
            stroke={colorOf(row, i)}
            strokeDasharray={`${Math.max(len - 1.5, 0.5)} ${c}`}
            strokeDashoffset={-offset}
            className="report-ring-seg"
          >
            <title>{`${row.name}: ${hrs(row.seconds)}`}</title>
          </circle>
        );
        offset += len;
        return seg;
      })}
      <text x="70" y="66" className="report-ring-total">{hrs(total)}</text>
      <text x="70" y="84" className="report-ring-caption">tracked</text>
    </svg>
  );
}

function ReportTable({ rows, money, total }: { rows: ReportRow[]; money: boolean; total: number }) {
  return (
    <div className="table-scroll">
      <table className="ts-table report-table">
        <thead>
          <tr>
            <th>Name</th>
            <th className="num">Hours</th>
            {money && <th className="num">Billable</th>}
            {money && <th className="num">Amount</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={row.id ?? "none"}>
              <td>
                <span className="client-dot" style={{ background: colorOf(row, i) }} /> {row.name}
                <span className="muted small"> · {Math.round((row.seconds / total) * 100)}%</span>
              </td>
              <td className="num">{formatHours(row.seconds)}</td>
              {money && <td className="num">{formatHours(row.billable_seconds ?? 0)}</td>}
              {money && <td className="num">{formatAmounts(row.amounts) || "—"}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BudgetRow({ b }: { b: BudgetStatus }) {
  const pct = Math.round(b.ratio * 100);
  const state = b.ratio >= 1 ? "over" : b.ratio >= 0.8 ? "warn" : "ok";
  const fmt = (v: number) => (b.kind === "hours" ? hrs(v) : formatMoney(v, b.currency));
  const left = b.limit - b.spent;
  return (
    <li className={`budget-row ${state}`}>
      <div className="budget-row-head">
        <strong>{b.name}</strong>
        <span className="muted small">
          {b.scope === "board" ? "board" : "client"} · {b.period === "month" ? "this month" : "in total"}
        </span>
        <span className="budget-pct">{pct}%</span>
      </div>
      <div className="budget-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(pct, 100)} aria-label={`${b.name} budget used`}>
        <span style={{ width: `${Math.min(pct, 100)}%` }} />
      </div>
      <div className="muted small">
        {fmt(b.spent)} of {fmt(b.limit)} · {left >= 0 ? `${fmt(left)} left` : `${fmt(-left)} over`}
      </div>
    </li>
  );
}
