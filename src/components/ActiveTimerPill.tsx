import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ActiveTimer } from "../api.ts";
import { notifyLocal, useLive } from "../live.ts";
import { formatClock } from "../format.ts";
import { IconStop } from "./Icons.tsx";
import { PomodoroSync } from "./PomodoroBar.tsx";

/** Same-tab signal "the running timer may have changed" (the server only echoes to other tabs). */
const EVENT = "timer-changed";
export const TimerSync = {
  changed: () => window.dispatchEvent(new Event(EVENT)),
};

/**
 * Phone-only strip showing the running timer on every tab: dot, task, live
 * time, stop. Tapping the task opens its board. State comes from
 * GET /api/timer/active and refreshes through the live-sync channel plus
 * TimerSync for this tab.
 */
export function ActiveTimerPill({ onOpenBoard }: { onOpenBoard: (boardId: string) => void }) {
  const [active, setActive] = useState<ActiveTimer | null>(null);
  // elapsed_seconds is the server's view; adding the time since we fetched it
  // keeps the clock right even when the phone's clock is off.
  const fetchedAt = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const { active: next } = await api.activeTimer();
      fetchedAt.current = Date.now();
      setNow(Date.now());
      setActive(next);
    } catch {
      /* transient; the next change retries */
    }
  }, []);

  useEffect(() => void load(), [load]);
  useLive(() => void load());
  useEffect(() => {
    window.addEventListener(EVENT, load);
    return () => window.removeEventListener(EVENT, load);
  }, [load]);

  const runningId = active?.entry_id;
  useEffect(() => {
    if (!runningId) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [runningId]);

  if (!active) return null;

  const elapsed = Math.max(0, active.elapsed_seconds + Math.floor((now - fetchedAt.current) / 1000));

  async function stop() {
    if (!active) return;
    setBusy(true);
    try {
      await api.stopTimer(active.task_id);
      PomodoroSync.changed();
      setActive(null);
      notifyLocal(); // an open board refreshes its cards
    } catch {
      await load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="timer-pill">
      <button
        type="button"
        className="timer-pill-main"
        aria-label={`Open board ${active.board_name}: ${active.task_title}, timer running`}
        onClick={() => onOpenBoard(active.board_id)}
      >
        <span className="rec-dot" aria-hidden="true" />
        <span className="timer-pill-text">
          <span className="timer-pill-title ellipsis">{active.task_title}</span>
          <span className="timer-pill-board ellipsis">{active.board_name}</span>
        </span>
        <span className="time-value live" aria-hidden="true">
          {formatClock(elapsed)}
        </span>
      </button>
      <button
        type="button"
        className="timer-pill-stop"
        disabled={busy}
        aria-label={`Stop timer: ${active.task_title}`}
        onClick={() => void stop()}
      >
        <IconStop size={16} />
      </button>
    </div>
  );
}
