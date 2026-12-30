// The sections of Settings, shared with the account menu (phone and rail), which
// links straight to some of them. Kept out of Settings.tsx so the menu does not pull
// the lazily loaded Settings chunk into the first page.
import type { User } from "../shared/types.ts";

export type Section =
  | "account"
  | "plan"
  | "members"
  | "time"
  | "pomodoro"
  | "notifications"
  | "clients"
  | "appearance"
  | "data"
  | "integrations";

export const SECTIONS: { id: Section; label: string }[] = [
  { id: "account", label: "Account" },
  { id: "plan", label: "Plan" },
  { id: "members", label: "Members" },
  { id: "time", label: "Time tracking" },
  { id: "pomodoro", label: "Pomodoro" },
  { id: "notifications", label: "Notifications" },
  { id: "clients", label: "Clients" },
  { id: "appearance", label: "Appearance" },
  { id: "data", label: "Data" },
  { id: "integrations", label: "Integrations" },
];

/** "/settings/members" -> "members"; null for any other address or an unknown section. */
export function sectionOfPath(path: string): Section | null {
  const m = /^\/settings\/([a-z]+)\/*$/.exec(path);
  return SECTIONS.find((s) => s.id === m?.[1])?.id ?? null;
}

/** The sections this login sees, in order. */
export function visibleSections(user: Pick<User, "role" | "billing"> | null, features: { membersTab: boolean }) {
  return SECTIONS.filter((s) => {
    // Members is owner-only (a member never sees the tab), and hidden when the owner turned team features off.
    if (s.id === "members") return features.membersTab;
    // The owner pays; hidden where Pro is not sold.
    if (s.id === "plan") return user?.role === "owner" && user.billing === true;
    // Viewers only read: no tracking, voice, clients, data or Pomodoro settings.
    if (user?.role === "viewer") return ["account", "notifications", "appearance", "integrations"].includes(s.id);
    return true;
  });
}
