import type { TimesheetResponse } from "../../shared/types.ts";
import { formatAmounts, formatDuration, formatHours } from "../format.ts";

/**
 * The page that "Save as PDF" prints. It is hidden on screen and is the only
 * thing visible in print (see .print-sheet in index.css). Built from the same
 * data as the timesheet, so it carries whatever the caller may see: `amounts`
 * are already left out by the Worker for people who may not see money.
 */
export function TimesheetPrint({
  data,
  filters,
  showMoney,
}: {
  data: TimesheetResponse;
  filters: string[];
  showMoney: boolean;
}) {
  const money = showMoney && (data.amounts?.length ?? 0) > 0;
  return (
    <div className="print-sheet" aria-hidden="true">
      <h1>Timesheet</h1>
      <p className="print-meta">
        {data.start} – {data.end}
        {filters.length > 0 && ` · ${filters.join(" · ")}`}
      </p>

      {data.by_client.length > 0 && (
        <table className="print-table">
          <thead>
            <tr>
              <th>Client</th>
              <th className="num">Hours</th>
              <th className="num">Time</th>
              {money && <th className="num">Amount</th>}
            </tr>
          </thead>
          <tbody>
            {data.by_client.map((c) => (
              <tr key={c.client_id ?? "none"}>
                <td>{c.client_name}</td>
                <td className="num">{formatHours(c.duration_seconds)}</td>
                <td className="num">{formatDuration(c.duration_seconds)}</td>
                {money && <td className="num">{formatAmounts(c.amounts) || "—"}</td>}
              </tr>
            ))}
            <tr className="print-total">
              <td>Total</td>
              <td className="num">{formatHours(data.total_seconds)}</td>
              <td className="num">{formatDuration(data.total_seconds)}</td>
              {money && <td className="num">{formatAmounts(data.amounts)}</td>}
            </tr>
          </tbody>
        </table>
      )}

      <h2>Day by day</h2>
      {data.days.length === 0 ? (
        <p>No time tracked in this period.</p>
      ) : (
        <table className="print-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Client</th>
              <th>Task</th>
              <th className="num">Time</th>
              <th className="num">Hours</th>
            </tr>
          </thead>
          <tbody>
            {data.days.flatMap((day) =>
              day.tasks.map((t, i) => (
                <tr key={`${day.date}-${t.task_id}`}>
                  <td>{i === 0 ? day.date : ""}</td>
                  <td>{t.client_name ?? ""}</td>
                  <td>
                    {t.task_title}
                    <span className="print-board"> · {t.board_name}</span>
                  </td>
                  <td className="num">{formatDuration(t.duration_seconds)}</td>
                  <td className="num">{formatHours(t.duration_seconds)}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      )}

      <p className="print-note">
        Time report generated from tracked time. It is not an invoice or a tax
        document; any amounts are for reference only.
      </p>
    </div>
  );
}
