import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Client, TimesheetResponse } from "../../shared/types.ts";
import { api } from "../api.ts";
import { CsvImport } from "./CsvImport.tsx";
import { IconChevron, IconDownload, IconUpload } from "./Icons.tsx";
import { PeriodNav } from "./PeriodNav.tsx";
import { Popover } from "./Popover.tsx";
import { Raccoon } from "./Raccoon.tsx";
import { TimesheetPrint } from "./TimesheetPrint.tsx";
import { useLive } from "../live.ts";
import { usePerms } from "../permissions.ts";
import { useAuth } from "../auth.tsx";
import {
  formatDate,
  formatAmounts,
  formatDuration,
  formatHours,
} from "../format.ts";
import { recallPeriod, rememberPeriod, useRememberedId } from "../remember.ts";

export function Timesheet() {
  const { canTrack, canSeeMoney } = usePerms();
  const { user } = useAuth();
  const [initial] = useState(() => recallPeriod("sheet_period"));
  const [start, setStart] = useState(initial.start);
  const [end, setEnd] = useState(initial.end);
  const [data, setData] = useState<TimesheetResponse | null>(null);
  const [clients, setClients] = useState<Client[]>([]);
  const [clientId, setClientId] = useRememberedId("sheet_client"); // "" = all, "none" = no client
  const clientRef = useRef(clientId);
  clientRef.current = clientId;
  const [personId, setPersonId] = useRememberedId("sheet_person"); // "" = everyone on the account
  const personRef = useRef(personId);
  personRef.current = personId;
  const canPickNone = user?.role !== "viewer" || user.viewer_scope === "all";
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const exportRef = useRef<HTMLButtonElement>(null);
  const exportId = useId();
  // Only the newest request may update the screen: quick ‹ › clicks or a
  // live refresh must not let a slow, older response overwrite a newer one.
  const seq = useRef(0);

  const load = useCallback(async (s: string, e: string, quiet = false, cid = clientRef.current, pid = personRef.current) => {
    const mine = ++seq.current;
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await api.timesheet(s, e, cid, pid);
      if (mine === seq.current) setData(res);
    } catch (err) {
      if (!quiet && mine === seq.current) {
        setError(err instanceof Error ? err.message : "Failed to load timesheet");
      }
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);

  // Refresh the shown period (without a spinner) when another device logs time.
  const rangeRef = useRef({ start, end });
  rangeRef.current = { start, end };
  useLive(() => void load(rangeRef.current.start, rangeRef.current.end, true), ["time", "board", "account"]);

  useEffect(() => {
    load(start, end);
    api
      .listClients()
      .then((r) => {
        setClients(r.clients);
        // A remembered client that is gone (or not visible any more): back to all of them.
        const c = clientRef.current;
        if (c === "" || (c === "none" && canPickNone) || r.clients.some((x) => x.id === c)) return;
        setClientId("");
        load(rangeRef.current.start, rangeRef.current.end, false, "");
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A remembered person who is not in the list any more would filter with nothing to show
  // it: checked once, with the first answer.
  const personChecked = useRef(personId === "");
  useEffect(() => {
    if (!data || personChecked.current) return;
    personChecked.current = true;
    if (data.people.length > 1 && data.people.some((p) => p.user_id === personRef.current)) return;
    setPersonId("");
    load(rangeRef.current.start, rangeRef.current.end, false, clientRef.current, "");
  }, [data, load, setPersonId]);

  // PDF = the browser's print dialog showing only <TimesheetPrint>. The page
  // title becomes the suggested file name.
  const [printMoney, setPrintMoney] = useState(false);
  const showAmounts = canSeeMoney && (data?.amounts?.length ?? 0) > 0;
  function printPdf(withMoney: boolean) {
    if (!data) return;
    setPrintMoney(withMoney);
    const title = document.title;
    document.title = `timesheet_${data.start}_to_${data.end}`;
    const restore = () => {
      document.title = title;
      window.removeEventListener("afterprint", restore);
    };
    window.addEventListener("afterprint", restore);
    // Let React render the sheet with the chosen money setting first.
    setTimeout(() => window.print(), 50);
  }
  const printFilters = [
    clientId === "none"
      ? "No client"
      : clients.find((c) => c.id === clientId)?.name,
    data?.people.find((p) => p.user_id === personId)?.name ||
      data?.people.find((p) => p.user_id === personId)?.email,
  ].filter((x): x is string => !!x);

  function changePeriod(s: string, e: string) {
    setStart(s);
    setEnd(e);
    rememberPeriod("sheet_period", s, e);
    load(s, e);
  }

  return (
    <div className="timesheet">
      <div className="ts-toolbar">
        <PeriodNav start={start} end={end} onChange={changePeriod} />
        <div className="ts-filters">
          <select
            aria-label="Client"
            value={clientId}
            onChange={(e) => {
              setClientId(e.target.value);
              load(start, end, false, e.target.value);
            }}
          >
            <option value="">All clients</option>
            {canPickNone && (
              <option value="none">No client</option>
            )}
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {data && data.people.length > 1 && (
            <select
              aria-label="Person"
              value={personId}
              onChange={(e) => {
                setPersonId(e.target.value);
                load(start, end, false, clientRef.current, e.target.value);
              }}
            >
              <option value="">Everyone</option>
              {data.people.map((p) => (
                <option key={p.user_id} value={p.user_id}>
                  {p.name || p.email}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="ts-actions">
          {canTrack && (
            <CsvImport
              className="btn accent ts-icon-btn"
              label={
                <>
                  <IconUpload />
                  <span className="ts-btn-text">Import CSV</span>
                </>
              }
              onImported={() => load(start, end)}
            />
          )}
          <button
            ref={exportRef}
            type="button"
            className="btn accent ts-icon-btn"
            aria-label="Export"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? exportId : undefined}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <IconDownload />
            <span className="ts-btn-text">Export</span>
            <span className="ts-btn-text">
              <IconChevron />
            </span>
          </button>
          {menuOpen && (
            <Popover anchorRef={exportRef} onClose={() => setMenuOpen(false)} id={exportId} label="Export" className="export-popover">
              <a
                role="menuitem"
                className="menu-item export-item"
                href={api.timesheetExportUrl(start, end, clientId, personId)}
                download
                onClick={() => setMenuOpen(false)}
              >
                <strong>Report for selected period</strong>
                <span>One row per day and task</span>
              </a>
              <button
                type="button"
                role="menuitem"
                className="menu-item export-item"
                onClick={() => {
                  setMenuOpen(false);
                  printPdf(true);
                }}
              >
                <strong>PDF{showAmounts ? " (with amounts)" : ""}</strong>
                <span>Print dialog, choose "Save as PDF"</span>
              </button>
              {showAmounts && (
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item export-item"
                  onClick={() => {
                    setMenuOpen(false);
                    printPdf(false);
                  }}
                >
                  <strong>PDF (hours only)</strong>
                  <span>Without rates and amounts</span>
                </button>
              )}
              <a
                role="menuitem"
                className="menu-item export-item"
                href={api.timeEntriesExportUrl}
                download
                onClick={() => setMenuOpen(false)}
              >
                <strong>Full backup (all entries)</strong>
                <span>Exact start/end times, can be restored</span>
              </a>
            </Popover>
          )}
        </div>
      </div>

      {error && <div className="banner-error">{error}</div>}

      {data && (
        <TimesheetPrint
          data={data}
          filters={printFilters}
          showMoney={printMoney && showAmounts}
        />
      )}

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
            {canSeeMoney && (data.amounts?.length ?? 0) > 0 && (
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
                      <td title={p.email} className="person-name">{p.name || p.email}</td>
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
                    {canSeeMoney && <th className="num">Earned</th>}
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
                        {(c.overlap_seconds ?? 0) > 0 && (
                          <span className="muted small"> · parallel merged</span>
                        )}
                      </td>
                      <td className="num">{formatHours(c.duration_seconds)}</td>
                      <td className="num">{formatDuration(c.duration_seconds)}</td>
                      {canSeeMoney && <td className="num">{formatAmounts(c.amounts) || "—"}</td>}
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
              <div className="empty-block with-mascot">
                <Raccoon pose="clock" size={120} />
                No time tracked in this period.
              </div>
            ) : (
              <div className="ts-days">
                {data.days.map((day) => {
                  // Subtract task durations already shown inside parallel groups so tasks aren't duplicated.
                  const groupedSecs = new Map<string, number>();
                  for (const g of day.parallel_groups ?? []) {
                    for (const t of g.tasks) {
                      groupedSecs.set(t.task_id, (groupedSecs.get(t.task_id) ?? 0) + t.duration_seconds);
                    }
                  }
                  const soloTasks = day.tasks
                    .map((t) => ({
                      ...t,
                      duration_seconds: t.duration_seconds - (groupedSecs.get(t.task_id) ?? 0),
                    }))
                    .filter((t) => t.duration_seconds > 0);
                  return (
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
                      {day.parallel_groups && day.parallel_groups.length > 0 && (
                        <div className="ts-parallel-groups">
                          {day.parallel_groups.map((g, idx) => (
                            <div key={`${g.client_id ?? "none"}:${g.started_at ?? ""}:${idx}`} className="ts-parallel-group">
                              <div className="ts-parallel-head">
                                <span className="ts-parallel-badge">Parallel</span>
                                <span>
                                  {g.client_name}
                                  {g.started_at && g.ended_at && (
                                    <>
                                      {" · "}
                                      {new Date(g.started_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                                      –
                                      {new Date(g.ended_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                                    </>
                                  )}
                                </span>
                                <span className="ts-parallel-total">
                                  {formatDuration(g.duration_seconds)} counted once
                                </span>
                              </div>
                              <table className="ts-table compact">
                                <tbody>
                                  {g.tasks.map((t) => (
                                    <tr key={t.task_id}>
                                      <td>{t.task_title}</td>
                                      <td className="muted">{t.board_name}</td>
                                      <td className="num muted">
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
                      {soloTasks.length > 0 && (
                        <table className="ts-table compact">
                          <tbody>
                            {soloTasks.map((t) => (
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
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
