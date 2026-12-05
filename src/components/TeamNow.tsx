import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, type TeamTimer } from "../api.ts";
import { useFeatures } from "../features.ts";
import { formatClock } from "../format.ts";
import { useLive } from "../live.ts";
import { Avatar, personLabel } from "../people.tsx";
import { Popover } from "./Popover.tsx";

/**
 * "Who is tracking now": a chip with the colleagues' running timers, shown only
 * while team features are on and somebody is tracking. A click lists person,
 * task, client and time. It refetches on live changes (the hub is per account,
 * so a colleague's start or stop arrives here) and slowly in case a timer ran
 * out on its own; the seconds tick locally.
 */
export function TeamNow() {
  const { team } = useFeatures();
  const [running, setRunning] = useState<TeamTimer[]>([]);
  const [loadedAt, setLoadedAt] = useState(() => Date.now());
  const [, setTick] = useState(0);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const close = useCallback(() => setOpen(false), []);

  const load = useCallback(async () => {
    try {
      const r = await api.teamTimers();
      setRunning(r.running);
      setLoadedAt(Date.now());
    } catch {
      // a status chip: stay quiet when the request fails
    }
  }, []);

  useEffect(() => {
    if (!team) {
      setRunning([]);
      return;
    }
    void load();
    // A safety net next to live sync: skipped while the tab is hidden (it was
    // 1,440 requests a day per open tab).
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 60_000);
    return () => clearInterval(t);
  }, [team, load]);
  // Titles, client names and people shown next to the running timers change too.
  useLive(() => void (team && load()), ["time", "board", "account"]);

  const any = running.length > 0;
  useEffect(() => {
    if (!any) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [any]);

  if (!team || !any) return null;
  const elapsed = (r: TeamTimer) => r.elapsed_seconds + Math.floor((Date.now() - loadedAt) / 1000);
  const first = running[0];
  const label =
    running.length === 1
      ? `${personLabel(first)} is tracking: ${first.task_title}`
      : `${running.length} colleagues are tracking`;

  return (
    <div className="team-now">
      <button
        ref={anchor}
        type="button"
        className="team-now-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={label}
        title={label}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="team-now-dot" aria-hidden="true" />
        <span className="team-now-faces">
          {running.slice(0, 3).map((r) => (
            <Avatar key={r.user_id} person={{ id: r.user_id, email: r.email, name: r.name, avatar: r.avatar, avatar_tone: r.avatar_tone }} />
          ))}
        </span>
        <span className="team-now-count">{running.length}</span>
      </button>
      {open && (
        <Popover anchorRef={anchor} onClose={close} id={panelId} role="dialog" label="Tracking now" align="end" className="team-now-panel">
          <ul className="team-now-list">
            {running.map((r) => (
              <li key={r.entry_id}>
                <Avatar person={{ id: r.user_id, email: r.email, name: r.name, avatar: r.avatar, avatar_tone: r.avatar_tone }} />
                <span className="team-now-what">
                  <strong>{personLabel(r)}</strong>
                  <span>
                    {r.task_title}
                    {r.client_name ? ` · ${r.client_name}` : ""}
                  </span>
                </span>
                <span className="team-now-time">{formatClock(elapsed(r))}</span>
              </li>
            ))}
          </ul>
        </Popover>
      )}
    </div>
  );
}
