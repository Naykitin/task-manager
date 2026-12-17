import { useEffect, useRef, useState } from "react";
import { formatClock } from "../format.ts";
import { useActiveTimer } from "../status.tsx";
import { IconStop } from "./Icons.tsx";
import { Popover } from "./Popover.tsx";

export { TimerSync } from "../status.tsx";

/**
 * Strip showing running timer(s) on every tab: dot, task, board, live time, stop.
 * Tapping a task opens its board. With parallel timers enabled, multiple active
 * tasks are listed with individual Stop buttons (collapsible on mobile when 4+,
 * popover on the compact desktop side rail).
 */
export function ActiveTimerPill({
  onOpenBoard,
  compact = false,
}: {
  onOpenBoard: (boardId: string) => void;
  compact?: boolean;
}) {
  const { active, timers, elapsed, elapsedFor, busy, busyIds, stop, stopAll } = useActiveTimer();
  const [expanded, setExpanded] = useState(true);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const railBtnRef = useRef<HTMLButtonElement>(null);
  const prevCount = useRef(timers.length);

  // Auto-collapse on mobile only when crossing 3 -> 4+ so user's "Show" choice sticks;
  // auto-expand again when the count drops to 3 or fewer.
  useEffect(() => {
    if (timers.length <= 3) setExpanded(true);
    else if (prevCount.current <= 3) setExpanded(false);
    prevCount.current = timers.length;
  }, [timers.length]);

  useEffect(() => {
    if (timers.length < 2) setPopoverOpen(false);
  }, [timers.length]);

  if (!active || timers.length === 0) return null;

  if (compact) {
    if (timers.length === 1) {
      // Side rail: single timer — dot + live time (opens the board), stop below.
      return (
        <div className="rail-timer">
          <button
            type="button"
            className="rail-timer-main"
            title={`${active.task_title} (${active.board_name})`}
            aria-label={`Open board ${active.board_name}: ${active.task_title}, timer running`}
            onClick={() => onOpenBoard(active.board_id)}
          >
            <span className="rec-dot" aria-hidden="true" />
            <span className="time-value live" aria-hidden="true">
              {formatClock(elapsed)}
            </span>
          </button>
          <button
            type="button"
            className="rail-btn stop"
            disabled={busyIds.has(active.task_id)}
            title="Stop timer"
            aria-label={`Stop timer: ${active.task_title}`}
            onClick={() => void stop(active.task_id)}
          >
            <IconStop size={16} />
          </button>
        </div>
      );
    }

    // Side rail: multiple timers — pulsing dot + count, opens a popover with individual Stop buttons.
    return (
      <div className="rail-timer">
        <button
          ref={railBtnRef}
          type="button"
          className="rail-timer-main"
          title={`${timers.length} timers running`}
          aria-label={`${timers.length} timers running`}
          aria-expanded={popoverOpen}
          onClick={() => setPopoverOpen((v) => !v)}
        >
          <span className="rec-dot" aria-hidden="true" />
          <span key={timers.length} className="time-value live badge-pop" aria-hidden="true">
            {timers.length} active
          </span>
        </button>
        {popoverOpen && (
          <Popover
            anchorRef={railBtnRef}
            side
            role="dialog"
            onClose={() => setPopoverOpen(false)}
            className="rail-timer-popover"
            label="Running timers"
          >
            <div className="rail-timer-popover-head">
              <strong>{timers.length} running timers</strong>
              <button
                type="button"
                className="btn-link danger"
                disabled={busy}
                onClick={() => void stopAll()}
              >
                Stop all
              </button>
            </div>
            <div className="rail-timer-popover-list">
              {timers.map((t) => (
                <div key={t.entry_id} className="rail-timer-row">
                  <button
                    type="button"
                    className="rail-timer-row-main"
                    onClick={() => {
                      setPopoverOpen(false);
                      onOpenBoard(t.board_id);
                    }}
                  >
                    <span className="timer-pill-text">
                      <span className="timer-pill-title ellipsis">{t.task_title}</span>
                      <span className="timer-pill-board ellipsis">
                        {t.board_name}
                        {t.client_name ? ` · ${t.client_name}` : ""}
                      </span>
                    </span>
                    <span className="time-value live">{formatClock(elapsedFor(t))}</span>
                  </button>
                  <button
                    type="button"
                    className="timer-pill-stop"
                    disabled={busyIds.has(t.task_id)}
                    title={`Stop timer: ${t.task_title}`}
                    aria-label={`Stop timer: ${t.task_title}`}
                    onClick={() => void stop(t.task_id)}
                  >
                    <IconStop size={15} />
                  </button>
                </div>
              ))}
            </div>
          </Popover>
        )}
      </div>
    );
  }

  // Phone dock / full-width strip
  if (timers.length === 1) {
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
          disabled={busyIds.has(active.task_id)}
          aria-label={`Stop timer: ${active.task_title}`}
          onClick={() => void stop(active.task_id)}
        >
          <IconStop size={16} />
        </button>
      </div>
    );
  }

  return (
    <div className="timer-pill-stack">
      {timers.length > 3 && (
        <div className="timer-pill-summary">
          <button
            type="button"
            className="timer-pill-summary-main"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <span className="rec-dot" aria-hidden="true" />
            <span key={timers.length} className="timer-pill-title badge-pop">
              {timers.length} active timers
            </span>
            <span className="muted small">{expanded ? "Hide" : "Show"}</span>
          </button>
          <button
            type="button"
            className="timer-pill-stop-all"
            disabled={busy}
            onClick={() => void stopAll()}
          >
            Stop all
          </button>
        </div>
      )}
      {expanded &&
        timers.map((t) => (
          <div key={t.entry_id} className="timer-pill">
            <button
              type="button"
              className="timer-pill-main"
              aria-label={`Open board ${t.board_name}: ${t.task_title}, timer running`}
              onClick={() => onOpenBoard(t.board_id)}
            >
              <span className="rec-dot" aria-hidden="true" />
              <span className="timer-pill-text">
                <span className="timer-pill-title ellipsis">{t.task_title}</span>
                <span className="timer-pill-board ellipsis">
                  {t.board_name}
                  {t.client_name ? ` · ${t.client_name}` : ""}
                </span>
              </span>
              <span className="time-value live" aria-hidden="true">
                {formatClock(elapsedFor(t))}
              </span>
            </button>
            <button
              type="button"
              className="timer-pill-stop"
              disabled={busyIds.has(t.task_id)}
              aria-label={`Stop timer: ${t.task_title}`}
              onClick={() => void stop(t.task_id)}
            >
              <IconStop size={16} />
            </button>
          </div>
        ))}
    </div>
  );
}
