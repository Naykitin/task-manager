import type { User } from "../shared/types.ts";
import { useAuth } from "./auth.tsx";

/**
 * What the UI shows for the signed-in role. This only HIDES things: the server
 * enforces the same matrix (worker/permissions.ts, worker/plan.ts) and answers
 * 403/404 anyway.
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
  /** The account's plan, and whether it includes the Pro features (worker/plan.ts). */
  plan: User["plan"];
  hasPro: boolean;
}

/** Free keeps to this many boards and clients (worker/plan.ts). */
export const FREE_BOARD_LIMIT = 1;
export const FREE_CLIENT_LIMIT = 1;

export function permsFor(user: User | null): Perms {
  const role = user?.role ?? "viewer";
  const isViewer = role === "viewer";
  const plan = user?.plan ?? "free";
  const hasPro = plan === "pro" || plan === "team";
  return {
    role,
    isOwner: role === "owner",
    isViewer,
    isNarrowed: role !== "owner" && user?.viewer_scope === "selected",
    canEdit: !isViewer,
    canDeleteBoard: role === "owner",
    // Free keeps one client (FREE_CLIENT_LIMIT); adding more is Pro, editing is not.
    canManageClients: role === "owner",
    canTrack: !isViewer,
    canEditAnyTime: role === "owner",
    canVoice: !isViewer && !(role !== "owner" && user?.viewer_scope === "selected"),
    canSeeMoney: user?.can_see_money === true,
    plan,
    hasPro,
  };
}

export function usePerms(): Perms {
  return permsFor(useAuth().user);
}
