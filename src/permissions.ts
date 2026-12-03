import type { User } from "../shared/types.ts";
import { useAuth } from "./auth.tsx";

/**
 * What the UI shows for the signed-in role. This only HIDES things: the server
 * enforces the same matrix (worker/permissions.ts) and answers 403/404 anyway.
 * Unknown or missing user = the most restrictive view.
 */
export interface Perms {
  role: User["role"];
  isOwner: boolean;
  isViewer: boolean;
  /** Limited to some clients: boards need a client of theirs, "no client" is not an option. */
  isNarrowed: boolean;
  /** Create/edit boards, columns, tasks, steps, links; move and delete columns and tasks. */
  canEdit: boolean;
  canDeleteBoard: boolean;
  canManageClients: boolean;
  /** Own timer, Pomodoro, manual time entries, CSV import. */
  canTrack: boolean;
  canEditAnyTime: boolean;
  canVoice: boolean;
  /** Rates and amounts may be shown (owner, or the owner switched it on). */
  canSeeMoney: boolean;
}

export function permsFor(user: User | null): Perms {
  const role = user?.role ?? "viewer";
  const isViewer = role === "viewer";
  return {
    role,
    isOwner: role === "owner",
    isViewer,
    isNarrowed: role !== "owner" && user?.viewer_scope === "selected",
    canEdit: !isViewer,
    canDeleteBoard: role === "owner",
    canManageClients: role === "owner",
    canTrack: !isViewer,
    canEditAnyTime: role === "owner",
    canVoice: !isViewer && !(role !== "owner" && user?.viewer_scope === "selected"),
    canSeeMoney: user?.can_see_money === true,
  };
}

export function usePerms(): Perms {
  return permsFor(useAuth().user);
}
