import { useEffect, useState } from "react";

/** Tracks a CSS media query. Phone layout is `(max-width: 759.98px)`. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

export const PHONE_QUERY = "(max-width: 759.98px)";
export const useIsPhone = () => useMediaQuery(PHONE_QUERY);

/**
 * Low landscape viewport: a phone turned sideways, a short desktop window, an
 * odd-shaped screen. Navigation moves to a side rail to give the height back.
 * Height decides, not the device; `min-aspect-ratio` keeps a portrait window
 * (e.g. a phone with the on-screen keyboard open) in the phone shell.
 * The CSS keys off the `.shell-rail` class that App sets from this query.
 */
export const RAIL_QUERY = "(max-height: 600px) and (min-aspect-ratio: 1/1)";

export type Shell = "rail" | "phone" | "desktop";

/** rail wins over phone, phone (<760px wide) wins over desktop. */
export function useShell(): Shell {
  const rail = useMediaQuery(RAIL_QUERY);
  const phone = useIsPhone();
  return rail ? "rail" : phone ? "phone" : "desktop";
}
