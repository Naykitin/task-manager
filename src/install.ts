// "Install the app": Chrome, Edge and Android hand the page a beforeinstallprompt
// event that can open the system install dialog later; Safari on iPhone and iPad has
// no such event, so there we can only explain Share -> Add to Home Screen.
// Imported by main.tsx so the event is caught even before any menu is opened.
import { useEffect, useState } from "react";

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const EVENT = "install-state-changed";
let deferred: InstallPromptEvent | null = null;

function standalone(): boolean {
  try {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true
    );
  } catch {
    return false;
  }
}

/** iPhone / iPad Safari (iPadOS reports itself as a Mac with touch). */
function appleMobile(): boolean {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault(); // no mini-infobar: the menu offers it instead
    deferred = e as InstallPromptEvent;
    window.dispatchEvent(new Event(EVENT));
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    window.dispatchEvent(new Event(EVENT));
  });
}

export interface InstallState {
  /** The browser can open its install dialog now. */
  canPrompt: boolean;
  /** Safari on iPhone/iPad, not installed: show the Share -> Add to Home Screen hint. */
  iosHint: boolean;
  /** Running as the installed app. */
  installed: boolean;
}

function read(): InstallState {
  const installed = standalone();
  return { canPrompt: !installed && deferred !== null, iosHint: !installed && appleMobile(), installed };
}

export function useInstall(): InstallState {
  const [state, setState] = useState(read);
  useEffect(() => {
    const on = () => setState(read());
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return state;
}

/** Opens the browser's install dialog; the event can be used once. */
export async function promptInstall(): Promise<void> {
  const e = deferred;
  if (!e) return;
  deferred = null;
  await e.prompt();
  await e.userChoice.catch(() => undefined);
  window.dispatchEvent(new Event(EVENT));
}
