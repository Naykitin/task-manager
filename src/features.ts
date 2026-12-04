import { useEffect, useState } from "react";
import { useAuth } from "./auth.tsx";

/**
 * Which parts of the interface are on show. Team features (members, private
 * boards, and later assignees and "who is tracking") appear when the account
 * has more than one person, unless the owner chose otherwise in Appearance.
 * This only HIDES things: permissions, data and MCP do not change.
 */
export type TeamMode = "auto" | "show" | "hide";

const KEY = "tm_team_mode";
const EVENT = "team-mode-changed";

export function getTeamMode(): TeamMode {
  try {
    const v = localStorage.getItem(KEY);
    return v === "show" || v === "hide" ? v : "auto";
  } catch {
    return "auto";
  }
}

export function setTeamMode(mode: TeamMode): void {
  try {
    if (mode === "auto") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, mode);
  } catch {
    // per-device convenience only
  }
  window.dispatchEvent(new Event(EVENT));
}

export interface Features {
  teamMode: TeamMode;
  /** Team features are on show (assignees, private boards, people filters). */
  team: boolean;
  /** Settings -> Members: the door to a team, kept in "auto" so a solo owner can invite. */
  membersTab: boolean;
}

export function useFeatures(): Features {
  const { user } = useAuth();
  const [teamMode, setMode] = useState<TeamMode>(getTeamMode);
  useEffect(() => {
    const on = () => setMode(getTeamMode());
    window.addEventListener(EVENT, on);
    window.addEventListener("storage", on);
    return () => {
      window.removeEventListener(EVENT, on);
      window.removeEventListener("storage", on);
    };
  }, []);
  // Members and viewers are in a team by definition; the switch is the owner's.
  const isOwner = user?.role === "owner";
  const together = (user?.team_size ?? 1) > 1;
  const team = !isOwner || teamMode === "show" || (teamMode === "auto" && together);
  return {
    teamMode,
    team,
    membersTab: isOwner && (teamMode !== "hide" || together),
  };
}
