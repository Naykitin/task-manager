import { formatClock } from "../format.ts";
import { useActiveTimer } from "../status.tsx";
import { IconStop } from "./Icons.tsx";

export { TimerSync } from "../status.tsx";

/**
 * Strip showing the running timer on every tab: dot, task, live time, stop.
 * Tapping the task opens its board. State comes from StatusProvider.
 */
export function ActiveTimerPill({
  onOpenBoard,
  compact = false,
}: {
  onOpenBoard: (boardId: string) => void;
  compact?: boolean;
}) {
  const { active, elapsed, busy, stop } = useActiveTimer();
  if (!active) return null;

  if (compact) {
    // Side rail: dot + live time (opens the board), stop below.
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
          disabled={busy}
          title="Stop timer"
          aria-label={`Stop timer: ${active.task_title}`}
          onClick={() => void stop()}
        >
          <IconStop size={16} />
        </button>
      </div>
    );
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
