import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Routes, useLocation, type Location } from "react-router-dom";
import { isLowPowerMode } from "../perf";

/** True inside a page layer that is currently animating out (unmounting soon). */
export const ExitingLayerContext = createContext(false);
export function useIsExitingLayer(): boolean {
  return useContext(ExitingLayerContext);
}

interface ExitingLayer {
  location: Location;
  key: string;
}

const EXIT_MS = 340;

/**
 * Plays cross-fade / slide transitions when `location.pathname` changes.
 * - Active route renders live children (keeps live router hooks for query-only updates).
 * - Previous route stays mounted briefly with its frozen `location` so it can exit smoothly.
 */
export function RouteTransition({
  children,
  enterClass = "rt-enter-forward",
  exitClass = "rt-exit-forward",
}: {
  children: ReactNode;
  enterClass?: string;
  exitClass?: string;
}) {
  const current = useLocation();
  const [exiting, setExiting] = useState<ExitingLayer[]>([]);
  const prevPathRef = useRef(current.pathname);
  const lastLocationRef = useRef(current);
  const timersRef = useRef(new Map<string, number>());

  if (prevPathRef.current === current.pathname) {
    lastLocationRef.current = current;
  }

  const reducedMotion =
    isLowPowerMode() ||
    (typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches));

  useEffect(() => {
    if (prevPathRef.current === current.pathname) return;
    prevPathRef.current = current.pathname;
    const outgoing = lastLocationRef.current;
    lastLocationRef.current = current;

    if (reducedMotion) {
      setExiting([]);
      return;
    }

    setExiting((prev) => {
      const filtered = prev.filter((l) => l.location.pathname !== current.pathname);
      const next = filtered.slice(-1);
      next.push({ location: outgoing, key: outgoing.key + ":" + Date.now() });
      return next;
    });
  }, [current]);

  useEffect(() => {
    const timers = timersRef.current;
    for (const l of exiting) {
      if (!timers.has(l.key)) {
        timers.set(
          l.key,
          window.setTimeout(() => {
            timers.delete(l.key);
            setExiting((prev) => prev.filter((x) => x.key !== l.key));
          }, EXIT_MS),
        );
      }
    }
    return () => {
      // timers for still-exiting layers stay until fired; cleaned on unmount below.
    };
  }, [exiting]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const t of timers.values()) window.clearTimeout(t);
      timers.clear();
    };
  }, []);

  return (
    <div className="rt-stack">
      {exiting.map((l) => (
        <div
          key={l.key}
          className={`rt-layer is-exiting${reducedMotion ? "" : ` ${exitClass}`}`}
          aria-hidden={true}
          onAnimationEnd={(e) => {
            if (e.target !== e.currentTarget) return;
            const t = timersRef.current.get(l.key);
            if (t) {
              window.clearTimeout(t);
              timersRef.current.delete(l.key);
            }
            setExiting((prev) => prev.filter((x) => x.key !== l.key));
          }}
        >
          <ExitingLayerContext.Provider value={true}>
            <Routes location={l.location}>{children}</Routes>
          </ExitingLayerContext.Provider>
        </div>
      ))}
      <div key={current.pathname} className={`rt-layer is-active${reducedMotion ? "" : ` ${enterClass}`}`}>
        <ExitingLayerContext.Provider value={false}>
          <Routes location={current}>{children}</Routes>
        </ExitingLayerContext.Provider>
      </div>
    </div>
  );
}
