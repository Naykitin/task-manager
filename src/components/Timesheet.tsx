import { useCallback, useEffect, useRef, useState } from "react";
import type { Client, TimesheetResponse } from "../../shared/types.ts";
import { api } from "../api.ts";
import { CsvImport } from "./CsvImport.tsx";
import { useLive } from "../live.ts";
import {
  formatDate,
  formatAmounts,
  formatDuration,
  formatHours,
  monthRange,
  toYmd,
} from "../format.ts";

export function Timesheet() {
  const initial = monthRange(new Date());
  const [start, setStart] = useState(initial.start);
  const [end, setEnd] = useState(initial.end);
  const [data, setData] = useState<TimesheetResponse | null>(null);
  const [clients, setClients] = useState<Client[]>([]);
  const [clientId, setClientId] = useState(""); // "" = all, "none" = no client
  const clientRef = useRef("");
  clientRef.current = clientId;
  const [personId, setPersonId] = useState(""); // "" = everyone on the account
  const personRef = useRef("");
  personRef.current = personId;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const load = useCallback(async (s: string, e: string, quiet = false, cid = clientRef.current, pid = personRef.current) => {
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    try {
      setData(await api.timesheet(s, e, cid, pid));
    } catch (err) {
      if (!quiet) setError(err instanceof Error ? err.message : "Failed to load timesheet");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  // Refresh the shown period (without a spinner) when another device logs time.
  const rangeRef = useRef({ start, end });
  rangeRef.current = { start, end };
  useLive(() => void load(rangeRef.current.start, rangeRef.current.end, true));

  useEffect(() => {
    load(start, end);
    api.listClients().then((r) => setClients(r.clients)).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function shiftMonth(delta: number) {
    const [y, m] = start.split("-").map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    const r = monthRange(d);
    setStart(r.start);
    setEnd(r.end);
    load(r.start, r.end);
  }

  function thisMonth() {
    const r = monthRange(new Date());
    setStart(r.start);
    setEnd(r.end);
    load(r.start, r.end);
  }

  return (
    <div className="timesheet">
      <div className="ts-toolbar">
        <div className="ts-range">
          <button className="btn ghost sm" onClick={() => shiftMonth(-1)}>
            ‹ Prev
          </button>
          <button className="btn ghost sm" onClick={thisMonth}>
            This month
          </button>
          <button className="btn ghost sm" onClick={() => shiftMonth(1)}>
            Next ›
          </button>
        </div>
        <div className="ts-dates">
          <label>
            From
            <input
              type="date"
              value={start}
              max={end}
              onChange={(e) => setStart(e.target.value)}
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={end}
              min={start}
              max={toYmd(new Date(2100, 0, 1))}
              onChange={(e) => setEnd(e.target.value)}
            />
          </label>
          <label>
            Client
            <select
              value={clientId}
              onChange={(e) => {
                setClientId(e.target.value);
                load(start, end, false, e.target.value);
              }}
            >
              <option value="">All clients</option>
              <option value="none">No client</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {data && data.people.length > 1 && (
            <label>
              Person
              <select
                value={personId}
                onChange={(e) => {
                  setPersonId(e.target.value);
                  load(start, end, false, clientRef.current, e.target.value);
                }}
              >
                <option value="">Everyone</option>
                {data.people.map((p) => (
                  <option key={p.user_id} value={p.user_id}>
                    {p.email}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className="btn primary sm" onClick={() => load(start, end)}>
            Apply
          </button>
        </div>
        <div className="ts-actions">
          <div className="menu-wrap" ref={menuRef}>
            <button
              className="btn accent sm"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              ⬇ Export CSV ▾
            </button>
            {menuOpen && (
              <div className="menu" role="menu">
                <a
                  role="menuitem"
                  href={api.timesheetExportUrl(start, end, clientId, personId)}
                  download
                  onClick={() => setMenuOpen(false)}
                >
                  <strong>Report for selected period</strong>
                  <span>One row per day and task</span>
                </a>
                <a
                  role="menuitem"
                  href={api.timeEntriesExportUrl}
                  download
                  onClick={() => setMenuOpen(false)}
                >
                  <strong>Full backup (all entries)</strong>
                  <span>Exact start/end times, can be restored</span>
                </a>
              </div>
            )}
          </div>
          <CsvImport onImported={() => load(start, end)} />
        </div>
      </div>

      {error && <div className="banner-error">{error}</div>}

      {loading || !data ? (
        <div className="center-pad">
          <div className="spinner" />
        </div>
      ) : (
        <>
          <div className="ts-summary">
            <div className="ts-card big">
              <div className="ts-label">Total for period</div>
              <div className="ts-value">
                {formatDuration(data.total_seconds)}
              </div>
              <div className="ts-sub">
                {formatHours(data.total_seconds)} hours ·{" "}
                {data.start} → {data.end}
              </div>
            </div>
            {data.amounts.length > 0 && (
              <div className="ts-card">
                <div className="ts-label">Earned</div>
                <div className="ts-value">{formatAmounts(data.amounts)}</div>
                <div className="ts-sub">At each client's hourly rate</div>
              </div>
            )}
            {data.in_progress_seconds > 0 && (
              <div className="ts-card warn">
                <div className="ts-label">In progress (not counted)</div>
                <div className="ts-value">
                  {formatDuration(data.in_progress_seconds)}
                </div>
                <div className="ts-sub">A timer is currently running</div>
              </div>
            )}
          </div>

          {data.people.length > 1 && (
            <div className="ts-panel">
              <h3>By person</h3>
              <table className="ts-table">
                <thead>
                  <tr>
                    <th>Person</th>
                    <th className="num">Hours</th>
                    <th className="num">Time</th>
                  </tr>
                </thead>
                <tbody>
                  {data.people.map((p) => (
                    <tr key={p.user_id}>
                      <td>{p.email}</td>
                      <td className="num">{formatHours(p.duration_seconds)}</td>
                      <td className="num">{formatDuration(p.duration_seconds)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {data.by_client.length > 0 && (
            <div className="ts-panel">
              <h3>By client</h3>
              <table className="ts-table">
                <thead>
                  <tr>
                    <th>Client</th>
                    <th className="num">Hours</th>
                    <th className="num">Time</th>
                    <th className="num">Earned</th>
                  </tr>
                </thead>
                <tbody>
                  {data.by_client.map((c) => (
                    <tr key={c.client_id ?? "none"}>
                      <td>
                        <span
                          className="client-dot"
                          style={{ background: c.color ?? "var(--border)" }}
                        />{" "}
                        {c.client_name}
                      </td>
                      <td className="num">{formatHours(c.duration_seconds)}</td>
                      <td className="num">{formatDuration(c.duration_seconds)}</td>
                      <td className="num">{formatAmounts(c.amounts) || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="ts-grid">
            <div className="ts-panel">
              <h3>By task</h3>
              {data.by_task.length === 0 ? (
                <div className="muted">No time in this period.</div>
              ) : (
                <table className="ts-table">
                  <thead>
                    <tr>
                      <th>Task</th>
                      <th>Board</th>
                      <th className="num">Hours</th>
                      <th className="num">Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.by_task.map((t) => (
                      <tr key={t.task_id}>
                        <td>{t.task_title}</td>
                        <td className="muted">{t.board_name}</td>
                        <td className="num">
                          {formatHours(t.duration_seconds)}
                        </td>
                        <td className="num">
                          {formatDuration(t.duration_seconds)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="ts-panel">
              <h3>By board</h3>
              {data.by_board.length === 0 ? (
                <div className="muted">No time in this period.</div>
              ) : (
                <table className="ts-table">
                  <thead>
                    <tr>
                      <th>Board</th>
                      <th className="num">Hours</th>
                      <th className="num">Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.by_board.map((b) => (
                      <tr key={b.board_id}>
                        <td>{b.board_name}</td>
                        <td className="num">
                          {formatHours(b.duration_seconds)}
                        </td>
                        <td className="num">
                          {formatDuration(b.duration_seconds)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div className="ts-panel">
            <h3>Day by day</h3>
            {data.days.length === 0 ? (
              <div className="empty-block">
                No time tracked in this period.
              </div>
            ) : (
              <div className="ts-days">
                {data.days.map((day) => (
                  <div key={day.date} className="ts-day">
                    <div className="ts-day-head">
                      <span className="ts-day-date">
                        {formatDate(day.date + "T00:00:00")}
                      </span>
                      <span className="ts-day-total">
                        {formatDuration(day.total_seconds)} ·{" "}
                        {formatHours(day.total_seconds)}h
                      </span>
                    </div>
                    <table className="ts-table compact">
                      <tbody>
                        {day.tasks.map((t) => (
                          <tr key={t.task_id}>
                            <td>{t.task_title}</td>
                            <td className="muted">{t.board_name}</td>
                            <td className="num">
                              {formatDuration(t.duration_seconds)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
