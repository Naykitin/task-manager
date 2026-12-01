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
