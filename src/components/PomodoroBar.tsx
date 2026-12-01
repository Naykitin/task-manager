import { api } from "../api.ts";
import { formatClock } from "../format.ts";
import { PHASE_LABEL, usePomodoro } from "../status.tsx";

// The state, the ticker and the "phase ended" sound live in StatusProvider so
// they survive layout changes; this is only the view.
export { PomodoroSync, requestPomodoroNotifications } from "../status.tsx";

export function PomodoroBar() {
  const { session, remainingMs, busy, error, act } = usePomodoro();

  if (!session) return null;

  const total = session.duration_seconds * 1000;
  const pct = total > 0 ? Math.min(100, Math.max(0, ((total - remainingMs) / total) * 100)) : 0;
  const isBreak = session.phase !== "focus";
  const waiting = session.status === "waiting";
  const secs = Math.ceil(remainingMs / 1000);

  return (
    <div className={`pomo-bar ${isBreak ? "break" : "focus"}`} role="status" aria-live="polite">
      <div className="pomo-main">
        <span className="pomo-phase">
          {isBreak ? "☕" : "🍅"} {PHASE_LABEL[session.phase]}
          {session.status === "paused" && " · paused"}
        </span>
        <span className="pomo-time">{formatClock(secs)}</span>
        <span className="pomo-task" title={session.task_title}>
          {session.task_title}
        </span>
        <span className="pomo-cycle muted" title="Focus intervals completed in this session">
          🍅 {session.cycle}
        </span>
      </div>
      <div className="pomo-actions">
        {waiting && (
          <button className="btn primary sm" disabled={busy} onClick={() => act(() => api.pomodoroAction("next"))}>
            ▶ Start {PHASE_LABEL[session.phase].toLowerCase()}
          </button>
        )}
        {session.status === "running" && (
          <button className="btn ghost sm" disabled={busy} onClick={() => act(() => api.pomodoroAction("pause"))}>
            ⏸ Pause
          </button>
        )}
        {session.status === "paused" && (
          <button className="btn primary sm" disabled={busy} onClick={() => act(() => api.pomodoroAction("resume"))}>
            ▶ Resume
          </button>
        )}
        {!(waiting && session.phase === "focus") && (
          <button className="btn ghost sm" disabled={busy} onClick={() => act(() => api.pomodoroAction("skip"))}>
            ⏭ Skip
          </button>
        )}
        <button className="btn danger sm" disabled={busy} onClick={() => act(() => api.pomodoroAction("stop"))}>
          ■ Stop
        </button>
      </div>
      {error && <span className="pomo-error">{error}</span>}
      <div className="pomo-progress" aria-hidden="true">
        <span style={{ width: `${waiting ? 0 : pct}%` }} />
      </div>
    </div>
  );
}
