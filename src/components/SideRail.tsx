import type { ReactElement } from "react";
import { usePomodoro } from "../status.tsx";
import { AccountMenu } from "./AccountMenu.tsx";
import { ActiveTimerPill } from "./ActiveTimerPill.tsx";
import { IconBoard, IconClock, IconSettings } from "./Icons.tsx";
import type { View } from "./MobileDock.tsx";
import { Segmented } from "./Segmented.tsx";
import { PomodoroBar } from "./PomodoroBar.tsx";
import type { Section } from "../settingsSections.ts";

const ITEMS: { view: View; label: string; icon: ReactElement }[] = [
  { view: "board", label: "Board", icon: <IconBoard /> },
  { view: "timesheet", label: "Time", icon: <IconClock /> },
  { view: "settings", label: "Settings", icon: <IconSettings /> },
];

interface Props {
  view: View;
  onView: (v: View) => void;
  onOpenBoard: (boardId: string) => void;
  onOpenSettings: (section: Section) => void;
}

/**
 * Low landscape screens: navigation and the running timer move to a vertical
 * rail at the leading edge, so the whole height goes to the board. Primary
 * navigation sits at the top, status at the bottom; the order matches the
 * phone dock (Board, Time, Settings).
 */
export function SideRail({ view, onView, onOpenBoard, onOpenSettings }: Props) {
  // A Pomodoro focus run is also a running timer: show only the Pomodoro block.
  const { session } = usePomodoro();
  return (
    <aside className="rail">
      <AccountMenu side onOpenSettings={onOpenSettings} />
      <Segmented
        kind="nav"
        bare
        label="Main"
        className="rail-nav"
        itemClassName="rail-item"
        value={view}
        options={ITEMS.map((it) => ({ id: it.view, label: it.label, icon: it.icon, ariaLabel: it.label, title: it.label }))}
        onChange={onView}
      />
      <div className="rail-status">
        {session ? <PomodoroBar compact /> : <ActiveTimerPill compact onOpenBoard={onOpenBoard} />}
      </div>
    </aside>
  );
}
