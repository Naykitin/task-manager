import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type TeamTimer } from "./api.ts";
import { useLive } from "./live.ts";
import { Avatar, personLabel } from "./people.tsx";

/**
 * "Who is working on this task": colleagues with a running timer, by task. The
 * point is coordination (two people do not pick up the same task), not control,
 * so the UI shows faces only, never for how long. The server decides who may see
 * it (viewers never; members only while the owner's members_see_activity is on)
 * and answers an empty list otherwise.
 */
export type Worker = Pick<TeamTimer, "user_id" | "email" | "name" | "avatar" | "avatar_tone">;

type PresenceMap = ReadonlyMap<string, readonly Worker[]>;

const EMPTY: PresenceMap = new Map();
const NOBODY: readonly Worker[] = [];
const PresenceContext = createContext<PresenceMap>(EMPTY);

function byTask(running: TeamTimer[]): PresenceMap {
  const map = new Map<string, Worker[]>();
  for (const r of running) {
    const list = map.get(r.task_id) ?? [];
    list.push({ user_id: r.user_id, email: r.email, name: r.name, avatar: r.avatar, avatar_tone: r.avatar_tone });
    map.set(r.task_id, list);
  }
  return map;
}

/** Same people on the same tasks: keep the old map so cards do not re-render. */
function key(running: TeamTimer[]): string {
  return running
    .map((r) => `${r.task_id}:${r.user_id}:${r.name ?? ""}:${r.avatar ?? ""}:${r.avatar_tone ?? ""}`)
    .sort()
    .join("|");
}

/**
 * Loads the colleagues' running timers while `enabled` (team features on) and
 * shares them with the cards below. Refetches on live changes (a colleague's
 * start or stop arrives through the account hub) and slowly while visible, in
 * case a timer ran out on its own.
 */
export function PresenceProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [map, setMap] = useState<PresenceMap>(EMPTY);
  const last = useRef("");

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const { running } = await api.teamTimers();
      const k = key(running);
      if (k === last.current) return;
      last.current = k;
      setMap(running.length ? byTask(running) : EMPTY);
    } catch {
      // a hint, not data: stay quiet when the request fails
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      last.current = "";
      setMap(EMPTY);
      return;
    }
    void load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 60_000);
    return () => clearInterval(t);
  }, [enabled, load]);
  // "account": names, avatars and the owner's switch change too.
  useLive(() => void load(), ["time", "board", "account"]);

  return <PresenceContext.Provider value={map}>{children}</PresenceContext.Provider>;
}

/** The colleagues tracking time on this task right now (never the caller). */
export function useWorkingOn(taskId: string | undefined): readonly Worker[] {
  const map = useContext(PresenceContext);
  return (taskId && map.get(taskId)) || NOBODY;
}

/** "Anna is working on this", "Anna and Ben are…", "Anna and 2 others are…". */
export function workingLabel(workers: readonly Worker[]): string {
  const names = workers.map(personLabel);
  if (names.length === 1) return `${names[0]} is working on this`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are working on this`;
  return `${names[0]} and ${names.length - 1} others are working on this`;
}

/**
 * Faces of the colleagues working on a task, each with a small "live" dot. One
 * accessible name for the group; at most two faces, then "+N".
 */
export function WorkingFaces({ workers, className = "working" }: { workers: readonly Worker[]; className?: string }) {
  if (workers.length === 0) return null;
  const label = workingLabel(workers);
  const shown = workers.slice(0, 2);
  return (
    <span className={className} role="img" aria-label={label} title={label}>
      {shown.map((w) => (
        <span key={w.user_id} className="working-face" aria-hidden="true">
          <Avatar person={{ id: w.user_id, email: w.email, name: w.name, avatar: w.avatar, avatar_tone: w.avatar_tone }} />
          <span className="working-dot" />
        </span>
      ))}
      {workers.length > shown.length && (
        <span className="working-more" aria-hidden="true">
          +{workers.length - shown.length}
        </span>
      )}
    </span>
  );
}
