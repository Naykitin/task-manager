// Where you were in this browser tab: the open screen and the filters of the Time screen.
// Kept in sessionStorage, so a reload changes nothing on screen, while a new tab (and the
// next day's first one) starts fresh. Cleared on sign-out.
import { useCallback, useState } from "react";
import { monthRange, parseYmd, weekRange } from "./format.ts";

const PREFIX = "tm_at_";

function read(key: string): string | null {
  try {
    return sessionStorage.getItem(PREFIX + key);
  } catch {
    return null; // storage unavailable: nothing is remembered
  }
}

/** Remembers `value` for this tab; "" forgets it. */
export function remember(key: string, value: string): void {
  try {
    if (value) sessionStorage.setItem(PREFIX + key, value);
    else sessionStorage.removeItem(PREFIX + key);
  } catch {
    /* a convenience only */
  }
}

/** On sign-out: the next person in this tab starts clean. */
export function forgetAll(): void {
  try {
    for (const k of Object.keys(sessionStorage)) if (k.startsWith(PREFIX)) sessionStorage.removeItem(k);
  } catch {
    /* nothing was kept */
  }
}

/** The remembered value when it is one of `allowed`, else null. */
export function recall<T extends string>(key: string, allowed: readonly T[]): T | null {
  const v = read(key);
  return allowed.find((a) => a === v) ?? null;
}

/** useState for a free text id ("" = no choice). Whoever uses it checks that the id still exists. */
export function useRememberedId(key: string): [string, (v: string) => void] {
  const [value, setValue] = useState(() => read(key) ?? "");
  const set = useCallback(
    (v: string) => {
      setValue(v);
      remember(key, v);
    },
    [key],
  );
  return [value, set];
}

/**
 * The chosen period. This month is the default and is not kept, and this week is kept as
 * "week": a tab left open over the turn of a month or week shows the current one.
 */
export function recallPeriod(key: string): { start: string; end: string } {
  const now = new Date();
  const v = read(key);
  if (v === "week") return weekRange(now);
  const [start = "", end = ""] = (v ?? "").split("|");
  return parseYmd(start) && parseYmd(end) && start <= end ? { start, end } : monthRange(now);
}

export function rememberPeriod(key: string, start: string, end: string): void {
  const now = new Date();
  const is = (r: { start: string; end: string }) => r.start === start && r.end === end;
  remember(key, is(monthRange(now)) ? "" : is(weekRange(now)) ? "week" : `${start}|${end}`);
}
