import { useEffect, useState } from "react";
import type { NativeHost, NativePrefs } from "../host.ts";

/** Settings of the native app itself, kept on this computer. */
export function NativeAppCard({ host }: { host: NativeHost }) {
  const [prefs, setPrefs] = useState<NativePrefs | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    host.getPrefs().then(setPrefs, () => setError("The app settings could not be read."));
  }, [host]);

  async function update(patch: Partial<NativePrefs>) {
    setError(null);
    try {
      setPrefs(await host.setPrefs(patch));
    } catch (e) {
      setError(typeof e === "string" ? e : "This could not be saved.");
    }
  }

  const row = (key: "autostart" | "close_to_tray" | "shortcuts", title: string, help: string) => (
    <label className="switch-row">
      <input
        type="checkbox"
        checked={prefs?.[key] === true}
        disabled={!prefs}
        onChange={(e) => void update({ [key]: e.target.checked })}
      />
      <span>
        <strong>{title}</strong>
        <small>{help}</small>
      </span>
    </label>
  );

  return (
    <div className="settings-card">
      <h3>{host.name}</h3>
      {row("close_to_tray", "Keep running in the tray", "Closing the window leaves Naykit next to the clock, with your timer in reach.")}
      {row("autostart", "Start with the computer", "Naykit starts in the tray when you sign in to Windows.")}
      {row("shortcuts", "Keyboard shortcuts everywhere", "Ctrl+Alt+M shows or hides Naykit, Ctrl+Alt+N opens the small timer window, Ctrl+Alt+P pauses or resumes the timer.")}
      {prefs?.shortcut_problem && <p className="muted small">{prefs.shortcut_problem}</p>}
      {error && <div className="auth-error">{error}</div>}
      {host.shortcuts && (
        <details className="app-shortcuts">
          <summary>Shortcuts in the Naykit window</summary>
          <dl>
            {host.shortcuts.map((s) => (
              <div key={s.keys}>
                <dt>
                  <kbd>{s.keys}</kbd>
                </dt>
                <dd>{s.does}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  );
}
