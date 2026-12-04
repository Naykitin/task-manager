import { useCallback, useId, useRef, useState } from "react";
import { api } from "../api.ts";
import { formatClock } from "../format.ts";
import { PHASE_LABEL, usePomodoro } from "../status.tsx";
import { IconPause, IconPlay } from "./Icons.tsx";
import { PomodoroActions } from "./PomodoroBar.tsx";
import { Popover } from "./Popover.tsx";
import { Raccoon } from "./Raccoon.tsx";

/**
 * Pomodoro in the top bar (desktop and tablet): phase, time and a play/pause
 * button in one chip; the task is shown when the bar has room. A click on the
 * chip opens a panel with the task, the cycle count and every action.
 */
export function PomodoroChip() {
  const { session, remainingMs, busy, error, act } = usePomodoro();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const close = useCallback(() => setOpen(false), []);

  if (!session) return null;

  const total = session.duration_seconds * 1000;
  const waiting = session.status === "waiting";
  const paused = session.status === "paused";
  const pct = waiting || total <= 0 ? 0 : Math.min(100, Math.max(0, ((total - remainingMs) / total) * 100));
  const isBreak = session.phase !== "focus";
  const phase = PHASE_LABEL[session.phase];
  const time = formatClock(Math.ceil(remainingMs / 1000));
  const state = waiting ? ", waiting to start" : paused ? ", paused" : "";

  return (
    <div className={`pomo-chip ${isBreak ? "break" : "focus"}${paused || waiting ? " idle" : ""}`}>
      <button
        ref={anchor}
        type="button"
        className="pomo-chip-main"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${phase}${state}, ${time} left: ${session.task_title}. Pomodoro controls`}
        onClick={() => setOpen((v) => !v)}
      >
        <Raccoon pose={isBreak ? "wash" : "focus"} size={28} />
        <span className="pomo-chip-time">{time}</span>
        <span className="pomo-chip-task">{session.task_title}</span>
      </button>
      <span className="pomo-chip-ring">
        <svg viewBox="0 0 40 40" aria-hidden="true">
          <circle className="pomo-ring-track" cx="20" cy="20" r="18" />
          <circle className="pomo-ring-bar" cx="20" cy="20" r="18" pathLength={100} strokeDasharray="100" strokeDashoffset={100 - pct} />
        </svg>
      {waiting ? (
        <button type="button" className="pomo-chip-btn" disabled={busy} aria-label={`Start ${phase.toLowerCase()}`} title={`Start ${phase.toLowerCase()}`} onClick={() => act(() => api.pomodoroAction("next"))}>
          <IconPlay />
        </button>
      ) : paused ? (
        <button type="button" className="pomo-chip-btn" disabled={busy} aria-label="Resume Pomodoro" title="Resume" onClick={() => act(() => api.pomodoroAction("resume"))}>
          <IconPlay />
        </button>
      ) : (
        <button type="button" className="pomo-chip-btn" disabled={busy} aria-label="Pause Pomodoro" title="Pause" onClick={() => act(() => api.pomodoroAction("pause"))}>
          <IconPause />
        </button>
      )}
      </span>
      {error && (
        <span className="pomo-error" role="alert" title={error}>
          !
        </span>
      )}
      {open && (
        <Popover anchorRef={anchor} onClose={close} id={panelId} role="dialog" label="Pomodoro" align="start" className="pomo-panel">
          <div className="pomo-panel-head">
            <Raccoon pose={isBreak ? "wash" : "focus"} size={56} />
            <div className="pomo-panel-text">
              <span className="pomo-panel-phase">
                {phase}
                {paused && " · paused"}
                {waiting && " · ready"}
              </span>
              <span className="pomo-panel-time">{time}</span>
            </div>
          </div>
          <div className="pomo-panel-task" title={session.task_title}>
            {session.task_title}
          </div>
          <div className="pomo-panel-cycle muted">🍅 {session.cycle} focus intervals done</div>
          <PomodoroActions />
        </Popover>
      )}
    </div>
  );
}
