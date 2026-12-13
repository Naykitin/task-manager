import { useState } from "react";
import { usePerms } from "../permissions.ts";
import { ProGate } from "./ProGate.tsx";
import { Reports } from "./Reports.tsx";
import { Segmented } from "./Segmented.tsx";
import { Timesheet } from "./Timesheet.tsx";

const KEY = "tm_time_tab";
type Tab = "sheet" | "report";

function initialTab(): Tab {
  try {
    return localStorage.getItem(KEY) === "report" ? "report" : "sheet";
  } catch {
    return "sheet";
  }
}

/**
 * The Time screen: the Timesheet (entries by day) or the Report (totals, money, budgets).
 * `report`: open on the Report (the /time/report link of the budget alert emails).
 */
export function TimeView({ report = false }: { report?: boolean }) {
  const [tab, setTab] = useState<Tab>(() => (report ? "report" : initialTab()));
  const { hasPro } = usePerms();
  return (
    <div className="time-view">
      <Segmented
        label="Time view"
        value={tab}
        options={[
          { id: "sheet", label: "Timesheet" },
          { id: "report", label: "Report" },
        ]}
        onChange={(t) => {
          setTab(t);
          try {
            localStorage.setItem(KEY, t);
          } catch {
            // per-device convenience only
          }
        }}
      />
      {tab === "sheet" ? (
        <Timesheet />
      ) : hasPro ? (
        <Reports />
      ) : (
        <ProGate feature="Reports and budgets">
          <p className="muted">Totals by client and board, billable share, earnings and budgets, for any period.</p>
        </ProGate>
      )}
    </div>
  );
}
