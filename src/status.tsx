import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { PomodoroPhase } from "../shared/types.ts";
import { api, type ActiveTimer, type PomodoroState } from "./api.ts";
import { notifyLocal, useLive } from "./live.ts";
import { getPrefs, systemNotification } from "./notify.ts";

/**
 * Running timer and Pomodoro session, kept above the app shell. The views
 * (PomodoroBar, ActiveTimerPill) are mounted in different places depending on
 * the layout (top bar, phone dock, side rail); because the state lives here,
 * crossing a breakpoint neither refetches nor restarts the "phase ended"
 * logic (sound and notification fire exactly once).
 */

/** Same-tab signal "the Pomodoro session may have changed". */
const POMO_EVENT = "pomodoro-changed";
export const PomodoroSync = {
  changed: () => window.dispatchEvent(new Event(POMO_EVENT)),
};

/** Same-tab signal "the running timer may have changed" (the server only echoes to other tabs). */
const TIMER_EVENT = "timer-changed";
export const TimerSync = {
  changed: () => window.dispatchEvent(new Event(TIMER_EVENT)),
};

export function requestPomodoroNotifications(): void {
  try {
    // Ask only if the person wants Pomodoro notifications (Settings → Notifications).
    if (!getPrefs().pomodoroSystem) return;
    if ("Notification" in window && Notification.permission === "default") {
      void Notification.requestPermission();
    }
  } catch {
    /* notifications are optional */
  }
}

export const PHASE_LABEL: Record<PomodoroPhase, string> = {
  focus: "Focus",
  short_break: "Short break",
  long_break: "Long break",
};

function beep(): void {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.65);
    osc.onended = () => void ctx.close();
  } catch {
    /* sound is optional */
  }
}

/** End of a phase: a beep and/or a system notification, as chosen in Settings → Notifications. */
function announce(title: string, body: string): void {
  const prefs = getPrefs();
  if (prefs.pomodoroSound) beep();
  if (prefs.pomodoroSystem) systemNotification(title, body, "pomodoro");
}

interface PomodoroValue {
  session: NonNullable<PomodoroState["session"]> | null;
  remainingMs: number;
  busy: boolean;
  error: string | null;
  act: (fn: () => Promise<PomodoroState>) => Promise<void>;
}

interface TimerValue {
  active: ActiveTimer | null;
  elapsed: number;
  busy: boolean;
  stop: () => Promise<void>;
}

const PomodoroContext = createContext<PomodoroValue | null>(null);
const TimerContext = createContext<TimerValue | null>(null);

export function usePomodoro(): PomodoroValue {
  const v = useContext(PomodoroContext);
  if (!v) throw new Error("usePomodoro outside StatusProvider");
  return v;
}

export function useActiveTimer(): TimerValue {
  const v = useContext(TimerContext);
  if (!v) throw new Error("useActiveTimer outside StatusProvider");
  return v;
}

export function StatusProvider({ children }: { children: ReactNode }) {
  // ---- Pomodoro ----
  const [data, setData] = useState<PomodoroState | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [pBusy, setPBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settledKey = useRef<string>("");

  const loadPomodoro = useCallback(async () => {
    try {
      setData(await api.pomodoro());
    } catch {
      /* transient; the next change or tick retries */
    }
  }, []);

  useEffect(() => void loadPomodoro(), [loadPomodoro]);
  useEffect(() => {
    window.addEventListener(POMO_EVENT, loadPomodoro);
    return () => window.removeEventListener(POMO_EVENT, loadPomodoro);
  }, [loadPomodoro]);

  const session = data?.session ?? null;
  const running = session?.status === "running";

  // ---- running timer ----
  const [active, setActive] = useState<ActiveTimer | null>(null);
  // elapsed_seconds is the server's view; adding the time since we fetched it
  // keeps the clock right even when the device clock is off.
  const fetchedAt = useRef(Date.now());
  const [tBusy, setTBusy] = useState(false);

  const loadTimer = useCallback(async () => {
    try {
      const { active: next } = await api.activeTimer();
      fetchedAt.current = Date.now();
      setNow(Date.now());
      setActive(next);
    } catch {
      /* transient; the next change retries */
    }
  }, []);

  useEffect(() => void loadTimer(), [loadTimer]);
  useEffect(() => {
    window.addEventListener(TIMER_EVENT, loadTimer);
    return () => window.removeEventListener(TIMER_EVENT, loadTimer);
  }, [loadTimer]);

  // Settings can switch Pomodoro off (sent as every kind, so "time" covers it).
  useLive(() => {
    void loadPomodoro();
    void loadTimer();
  }, ["time", "board"]); // "board": the timer shows the task's title

  // One ticker for both: only while something is counting.
  const runningId = active?.entry_id;
  const ticking = Boolean(running || runningId);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [ticking]);

  const remainingMs = !session
    ? 0
    : running && session.phase_ends_at
      ? Math.max(0, Date.parse(session.phase_ends_at) - now)
      : (session.remaining_seconds ?? 0) * 1000;

  // The phase just ended: ask the server to settle it, then announce what is
  // next. This is the only place that does it, so it happens once per phase.
  const endKey = running && session ? `${session.phase}|${session.phase_ends_at}` : "";
  useEffect(() => {
    if (!endKey || remainingMs > 0 || settledKey.current === endKey) return;
    settledKey.current = endKey;
    const finished = session!.phase;
    void (async () => {
      try {
        const next = await api.pomodoro();
        setData(next);
        notifyLocal(); // the board's time totals changed too
        const s = next.session;
        if (finished === "focus") {
          announce("Focus complete 🍅", s ? `Time for a ${PHASE_LABEL[s.phase].toLowerCase()}.` : "Nice work.");
        } else {
          announce("Break is over", "Ready for the next focus?");
        }
      } catch {
        /* ignore */
      }
    })();
  }, [endKey, remainingMs, session]);

  const act = useCallback(async (fn: () => Promise<PomodoroState>) => {
    setPBusy(true);
    setError(null);
    try {
      setData(await fn());
      notifyLocal();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setPBusy(false);
    }
  }, []);

  const stop = useCallback(async () => {
    if (!active) return;
    setTBusy(true);
    try {
      await api.stopTimer(active.task_id);
      PomodoroSync.changed();
      setActive(null);
      notifyLocal(); // an open board refreshes its cards
    } catch {
      await loadTimer();
    } finally {
      setTBusy(false);
    }
  }, [active, loadTimer]);

  const elapsed = active
    ? Math.max(0, active.elapsed_seconds + Math.floor((now - fetchedAt.current) / 1000))
    : 0;

  const pomodoroValue = useMemo<PomodoroValue>(
    () => ({ session, remainingMs, busy: pBusy, error, act }),
    [session, remainingMs, pBusy, error, act],
  );
  const timerValue = useMemo<TimerValue>(
    () => ({ active, elapsed, busy: tBusy, stop }),
    [active, elapsed, tBusy, stop],
  );

  return (
    <PomodoroContext.Provider value={pomodoroValue}>
      <TimerContext.Provider value={timerValue}>{children}</TimerContext.Provider>
    </PomodoroContext.Provider>
  );
}
