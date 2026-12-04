import { api } from "../api.ts";
import { formatClock } from "../format.ts";
import { PHASE_LABEL, usePomodoro } from "../status.tsx";
import { Raccoon } from "./Raccoon.tsx";

// The state, the ticker and the "phase ended" sound live in StatusProvider so
// they survive layout changes; this is only the view.
export { PomodoroSync, requestPomodoroNotifications } from "../status.tsx";

export function PomodoroBar({ compact = false }: { compact?: boolean }) {
  const { session, remainingMs, busy, error, act } = usePomodoro();

  if (!session) return null;

  const total = session.duration_seconds * 1000;
  const pct = total > 0 ? Math.min(100, Math.max(0, ((total - remainingMs) / total) * 100)) : 0;
  const isBreak = session.phase !== "focus";
  const waiting = session.status === "waiting";
  const secs = Math.ceil(remainingMs / 1000);

  if (compact) {
    // Side rail: phase, time, one play/pause button, stop.
    const label = `${PHASE_LABEL[session.phase]}${session.status === "paused" ? ", paused" : ""}: ${session.task_title}`;
    return (
      <div className={`rail-pomo ${isBreak ? "break" : "focus"}`} role="status" aria-live="off" title={label}>
        <span className="rail-pomo-phase" aria-hidden="true">
          {isBreak ? "☕" : "🍅"}
        </span>
        <span className="rail-pomo-time" aria-label={`${label}, ${formatClock(secs)} left`}>
          {formatClock(secs)}
        </span>
        {waiting && (
          <button className="rail-btn" disabled={busy} title="Start next phase" aria-label="Start next phase" onClick={() => act(() => api.pomodoroAction("next"))}>
            ▶
          </button>
        )}
        {session.status === "running" && (
          <button className="rail-btn" disabled={busy} title="Pause" aria-label="Pause Pomodoro" onClick={() => act(() => api.pomodoroAction("pause"))}>
            ⏸
          </button>
        )}
        {session.status === "paused" && (
          <button className="rail-btn" disabled={busy} title="Resume" aria-label="Resume Pomodoro" onClick={() => act(() => api.pomodoroAction("resume"))}>
            ▶
          </button>
        )}
        <button className="rail-btn stop" disabled={busy} title="Stop Pomodoro" aria-label="Stop Pomodoro" onClick={() => act(() => api.pomodoroAction("stop"))}>
          ■
        </button>
        {error && (
          <span className="pomo-error" role="alert" title={error}>
            !
          </span>
        )}
        <div className="rail-pomo-progress" aria-hidden="true">
          <span style={{ width: `${waiting ? 0 : pct}%` }} />
        </div>
      </div>
    );
  }

  return (
    <div className={`pomo-bar ${isBreak ? "break" : "focus"}`} role="status" aria-live="polite">
      <div className="pomo-main">
        <span className="pomo-phase">
          <Raccoon pose={isBreak ? "wash" : "focus"} size={40} /> {PHASE_LABEL[session.phase]}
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
      <PomodoroActions />
      {error && <span className="pomo-error">{error}</span>}
      <div className="pomo-progress" aria-hidden="true">
        <span style={{ width: `${waiting ? 0 : pct}%` }} />
      </div>
    </div>
  );
}

// Pause/Resume, Skip and Stop: the full bar, and the panel under the top-bar chip.
export function PomodoroActions() {
  const { session, busy, act } = usePomodoro();
  if (!session) return null;
  const waiting = session.status === "waiting";
  return (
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
  );
}
