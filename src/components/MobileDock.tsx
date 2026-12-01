import type { ReactElement } from "react";
import { ActiveTimerPill } from "./ActiveTimerPill.tsx";
import { IconBoard, IconClock, IconSettings } from "./Icons.tsx";
import { PomodoroBar } from "./PomodoroBar.tsx";

export type View = "board" | "timesheet" | "settings";

const ITEMS: { view: View; label: string; icon: ReactElement }[] = [
  { view: "board", label: "Board", icon: <IconBoard /> },
  { view: "timesheet", label: "Time", icon: <IconClock /> },
  { view: "settings", label: "Settings", icon: <IconSettings /> },
];

interface Props {
  view: View;
  onView: (v: View) => void;
  onOpenBoard: (boardId: string) => void;
}

/**
 * Phone bottom area, one block: the running-timer strip and Pomodoro (when
 * either is active) above the main navigation. It sits in the flex column, so
 * the scrolling area above it is simply shorter and nothing hides behind it.
 */
export function MobileDock({ view, onView, onOpenBoard }: Props) {
  return (
    <div className="dock">
      <div className="dock-status">
        <ActiveTimerPill onOpenBoard={onOpenBoard} />
        <PomodoroBar />
      </div>
      <nav className="bottom-nav" aria-label="Main">
        {ITEMS.map((it) => (
          <button
            key={it.view}
            type="button"
            className={view === it.view ? "bottom-nav-item active" : "bottom-nav-item"}
            aria-current={view === it.view ? "page" : undefined}
            onClick={() => onView(it.view)}
          >
            {it.icon}
            <span>{it.label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
