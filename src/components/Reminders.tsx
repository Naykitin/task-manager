import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { useAuth } from "../auth.tsx";
import { useLive } from "../live.ts";
import { usePerms } from "../permissions.ts";
import { useActiveTimer } from "../status.tsx";
import { formatDuration, formatHours, formatMoney, toYmd } from "../format.ts";
import { fired, firstTime, getPrefs, notify, PREFS_EVENT } from "../notify.ts";

const BUDGET_EVERY_MS = 15 * 60_000;

/**
 * Watches for what Settings → Notifications asks for, while the app is open: a budget
 * reaching its threshold or used up, a timer running for long, nothing tracked today.
 * Each alert fires once (per entry, budget and month, or day) on this device.
 */
export function Reminders() {
  const { user } = useAuth();
  const { canTrack, hasPro } = usePerms();
  const { active, elapsed } = useActiveTimer();
  const [prefs, setPrefsState] = useState(getPrefs);
  const [minute, setMinute] = useState(() => Date.now());

  useEffect(() => {
    const on = () => setPrefsState(getPrefs());
    window.addEventListener(PREFS_EVENT, on);
    const t = window.setInterval(() => setMinute(Date.now()), 60_000);
    return () => {
      window.removeEventListener(PREFS_EVENT, on);
      window.clearInterval(t);
    };
  }, []);

  // A timer running for long.
  useEffect(() => {
    if (!prefs.timer || !active) return;
    if (elapsed < prefs.timerHours * 3600) return;
    if (!firstTime(`timer:${active.entry_id}:${prefs.timerHours}`)) return;
    notify(
      "Timer still running",
      `${active.task_title} · ${formatDuration(elapsed)}. Stop it if you are done.`,
      `timer-${active.entry_id}`,
      "alarm",
    );
  }, [prefs.timer, prefs.timerHours, active, elapsed]);

  // Budgets: the report lists every budget the user may see, with how much is used.
  const lastBudgetCheck = useRef(0);
  const checkBudgets = useCallback(async () => {
    // Budgets (and the report they come from) are Pro.
    if (!prefs.budgets || !hasPro) return;
    // Live updates can come in bursts: at most one check a minute.
    if (Date.now() - lastBudgetCheck.current < 60_000) return;
    lastBudgetCheck.current = Date.now();
    const today = toYmd(new Date());
    try {
      const { budgets } = await api.report(today, today);
      const month = today.slice(0, 7);
      for (const b of budgets) {
        const level = b.ratio >= 1 ? "100" : b.ratio >= prefs.budgetAt ? String(prefs.budgetAt) : null;
        if (!level) continue;
        if (!firstTime(`budget:${b.scope}:${b.id}:${level}:${b.period === "month" ? month : "total"}`)) continue;
        const fmt = (v: number) => (b.kind === "hours" ? `${formatHours(v)} h` : formatMoney(v, b.currency));
        notify(
          b.ratio >= 1 ? `Budget used up: ${b.name}` : `Budget at ${Math.round(b.ratio * 100)}%: ${b.name}`,
          `${fmt(b.spent)} of ${fmt(b.limit)}${b.period === "month" ? " this month" : ""}.`,
          `budget-${b.scope}-${b.id}`,
          "jar",
        );
      }
    } catch {
      // try again next time
    }
  }, [prefs.budgets, prefs.budgetAt, hasPro]);
  useEffect(() => {
    lastBudgetCheck.current = 0; // settings changed: check now
    void checkBudgets();
    const t = window.setInterval(() => {
      lastBudgetCheck.current = 0;
      void checkBudgets();
    }, BUDGET_EVERY_MS);
    return () => window.clearInterval(t);
  }, [checkBudgets]);
  // Budgets move with tracked time (and with a board's budget or client: sent as "time" too).
  useLive(() => void checkBudgets(), ["time"]);

  // Nothing tracked today, at the chosen time.
  useEffect(() => {
    if (!prefs.nothingToday || !canTrack || !user || active) return;
    const now = new Date(minute);
    const [h, m] = prefs.nothingAt.split(":").map(Number);
    if (now.getHours() * 60 + now.getMinutes() < h * 60 + m) return;
    const today = toYmd(now);
    const key = `today:${today}`;
    if (fired(key)) return; // decided for today: reminded, or time was there
    void (async () => {
      try {
        const sheet = await api.timesheet(today, today, "", user.id);
        if (!firstTime(key)) return;
        if (sheet.total_seconds > 0 || sheet.in_progress_seconds > 0) return;
        notify("Nothing tracked today", "Add what you worked on while you still remember it.", "nothing-today", "clock");
      } catch {
        // try again in a minute
      }
    })();
  }, [prefs.nothingToday, prefs.nothingAt, canTrack, user, active, minute]);

  return null;
}
