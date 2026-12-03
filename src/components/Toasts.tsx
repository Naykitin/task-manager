import { useEffect, useState } from "react";
import { TOAST_EVENT, type Toast } from "../notify.ts";
import { Raccoon } from "./Raccoon.tsx";

const SHOW_MS = 10_000;

/** In-app notices (reminders, budget alerts): a few at a time, they go away by themselves. */
export function Toasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  useEffect(() => {
    const on = (e: Event) => {
      const t = (e as CustomEvent<Toast>).detail;
      setToasts((ts) => [...ts.slice(-2), t]);
      window.setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== t.id)), SHOW_MS);
    };
    window.addEventListener(TOAST_EVENT, on);
    return () => window.removeEventListener(TOAST_EVENT, on);
  }, []);
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast">
          {t.pose && <Raccoon pose={t.pose} size={52} />}
          <div className="toast-text">
            <strong>{t.title}</strong>
            <span>{t.body}</span>
          </div>
          <button
            type="button"
            className="toast-close"
            aria-label="Dismiss"
            onClick={() => setToasts((ts) => ts.filter((x) => x.id !== t.id))}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
