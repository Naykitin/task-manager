import { useState } from "react";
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

/** The Time screen: the Timesheet (entries by day) or the Report (totals, money, budgets). */
export function TimeView() {
  const [tab, setTab] = useState<Tab>(initialTab);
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
      {tab === "sheet" ? <Timesheet /> : <Reports />}
    </div>
  );
}
