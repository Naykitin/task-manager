// Reminders and alerts: what to notify about (remembered per device, like the theme),
// and how. A notice always appears inside the app (a toast); when the browser allows
// notifications and the app is in the background, a system notification is shown too.
// Checks run only while the app is open: push to a closed app and email come later.

import type { RaccoonPose } from "./components/Raccoon.tsx";
import { nativeHost } from "./host.ts";

export interface NotifyPrefs {
  /** A budget reached `budgetAt` (e.g. 0.8) or was used up. */
  budgets: boolean;
  budgetAt: number;
  /** A timer has been running for `timerHours`. */
  timer: boolean;
  timerHours: number;
  /** Nothing tracked today by `nothingAt` (HH:MM, local). */
  nothingToday: boolean;
  nothingAt: string;
  /** End of a Pomodoro phase: a beep, and/or a system notification. */
  pomodoroSound: boolean;
  pomodoroSystem: boolean;
}

const KEY = "tm_notify";
const FIRED = "tm_notify_fired";
export const DEFAULT_PREFS: NotifyPrefs = {
  budgets: true,
  budgetAt: 0.8,
  timer: true,
  // Same default as the email reminder (email_prefs.timer_hours, 4).
  timerHours: 4,
  nothingToday: false,
  nothingAt: "18:00",
  pomodoroSound: true,
  pomodoroSystem: true,
};
export const PREFS_EVENT = "tm-notify-prefs";
export const TOAST_EVENT = "tm-toast";

export function getPrefs(): NotifyPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<NotifyPrefs>) } : DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
}

export function setPrefs(p: NotifyPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // not remembered, still applies until the page reloads
  }
  window.dispatchEvent(new Event(PREFS_EVENT));
}

/** Has `key` already fired on this device? (read-only) */
export function fired(key: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(FIRED) ?? "[]") as string[]).includes(key);
  } catch {
    return false;
  }
}

/** True the first time `key` is seen on this device (so each alert fires once). */
export function firstTime(key: string): boolean {
  try {
    const list: string[] = JSON.parse(localStorage.getItem(FIRED) ?? "[]");
    if (list.includes(key)) return false;
    list.push(key);
    localStorage.setItem(FIRED, JSON.stringify(list.slice(-200)));
    return true;
  } catch {
    return true;
  }
}

export interface Toast {
  id: number;
  title: string;
  body: string;
  /** Mascot pose shown next to the text in the app. */
  pose?: RaccoonPose;
}

let nextId = 1;

/** Shows a notice in the app, and a system notification when allowed and the app is in the background. */
export function notify(title: string, body: string, tag?: string, pose?: RaccoonPose): void {
  window.dispatchEvent(new CustomEvent<Toast>(TOAST_EVENT, { detail: { id: nextId++, title, body, pose } }));
  if (nativeHost() || document.visibilityState !== "visible") systemNotification(title, body, tag);
}

/** A system notification, if the browser allows them (through the service worker where needed). */
export function systemNotification(title: string, body: string, tag?: string): void {
  const native = nativeHost();
  if (native) return native.notify(title, body);
  try {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const opts = { body, tag, icon: "/icons/icon-192.png" };
    // Phones (and installed apps) only show notifications through the service worker.
    if ("serviceWorker" in navigator) {
      void navigator.serviceWorker.ready
        .then((r) => r.showNotification(title, opts))
        .catch(() => new Notification(title, opts));
    } else {
      new Notification(title, opts);
    }
  } catch {
    // notifications are optional
  }
}
