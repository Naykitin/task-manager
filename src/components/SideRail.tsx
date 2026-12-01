import type { ReactElement } from "react";
import { usePomodoro } from "../status.tsx";
import { AccountMenu } from "./AccountMenu.tsx";
import { ActiveTimerPill } from "./ActiveTimerPill.tsx";
import { IconBoard, IconClock, IconSettings } from "./Icons.tsx";
import type { View } from "./MobileDock.tsx";
import { PomodoroBar } from "./PomodoroBar.tsx";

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
 * Low landscape screens: navigation and the running timer move to a vertical
 * rail at the leading edge, so the whole height goes to the board. Primary
 * navigation sits at the top, status at the bottom; the order matches the
 * phone dock (Board, Time, Settings).
 */
export function SideRail({ view, onView, onOpenBoard }: Props) {
  // A Pomodoro focus run is also a running timer: show only the Pomodoro block.
  const { session } = usePomodoro();
  return (
    <aside className="rail">
      <AccountMenu side />
      <nav className="rail-nav" aria-label="Main">
        {ITEMS.map((it) => (
          <button
            key={it.view}
            type="button"
            className={view === it.view ? "rail-item active" : "rail-item"}
            aria-current={view === it.view ? "page" : undefined}
            aria-label={it.label}
            title={it.label}
            onClick={() => onView(it.view)}
          >
            {it.icon}
            <span aria-hidden="true">{it.label}</span>
          </button>
        ))}
      </nav>
      <div className="rail-status">
        {session ? <PomodoroBar compact /> : <ActiveTimerPill compact onOpenBoard={onOpenBoard} />}
      </div>
    </aside>
  );
}
