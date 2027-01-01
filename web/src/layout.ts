import { useEffect, useState } from "react";

/**
 * Single source of truth for the Blora side-panel breakpoint. Matches the CSS
 * media query in styles.css / mobile.css: at or below this width side panels
 * are rendered as bottom sheets instead of columns.
 */
export const BLORA_NARROW_QUERY = "(max-width: 1100px)";

export function useIsNarrow(query: string = BLORA_NARROW_QUERY): boolean {
  const [narrow, setNarrow] = useState(() => {
    try {
      return window.matchMedia(query).matches;
    } catch {
      return window.innerWidth <= 1100;
    }
  });
  useEffect(() => {
    let mql: MediaQueryList;
    try {
      mql = window.matchMedia(query);
    } catch {
      const onResize = () => setNarrow(window.innerWidth <= 1100);
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }
    const onChange = () => setNarrow(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return narrow;
}

/** Lock page scroll while a bottom sheet is open on narrow screens. */
export function useBodyScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [active]);
}
