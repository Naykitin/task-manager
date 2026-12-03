import type { ReactElement } from "react";
import { ActiveTimerPill } from "./ActiveTimerPill.tsx";
import { IconBoard, IconClock, IconSettings } from "./Icons.tsx";
import { Segmented } from "./Segmented.tsx";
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
      <Segmented
        kind="nav"
        bare
        label="Main"
        className="bottom-nav"
        itemClassName="bottom-nav-item"
        value={view}
        options={ITEMS.map((it) => ({ id: it.view, label: it.label, icon: it.icon }))}
        onChange={onView}
      />
    </div>
  );
}
