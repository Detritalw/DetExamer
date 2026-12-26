import { createContext, useContext, useEffect, useId, useRef } from "react";

export interface FocusModeApi {
  /** Register/unregister focus ownership by token. Multiple concurrent focus owners are ref-counted. */
  setFocus: (on: boolean, token?: string) => void;
  focus: boolean;
  isTransitioning: boolean;
  /** Trigger the workbench exit animation; calls `done` right after (Shell hands off to the normal shell). */
  leaveFocus: (done: () => void) => void;
}

export const FocusContext = createContext<FocusModeApi>({
  setFocus: () => {},
  focus: false,
  isTransitioning: false,
  leaveFocus: (done) => done(),
});

/**
 * Declares focus (workbench / immersion) mode for the current component.
 * Uses a stable per-instance token so one component unmounting never cancels
 * another component's focus ownership.
 */
export function useFocusMode(on: boolean): void {
  const api = useContext(FocusContext);
  const token = useId();
  const latest = useRef(api);
  latest.current = api;
  useEffect(() => {
    latest.current.setFocus(on, token);
    return () => {
      latest.current.setFocus(false, token);
    };
  }, [on, token]);
}

/** Wrap a callback (e.g. navigation on "退出") so the workbench plays its exit animation first. */
export function useLeaveFocusCallback(cb: () => void): () => void {
  const api = useContext(FocusContext);
  const latest = useRef(cb);
  latest.current = cb;
  const busyRef = useRef(false);

  return () => {
    if (busyRef.current) return;
    busyRef.current = true;
    if (!api.focus) {
      latest.current();
      return;
    }
    api.leaveFocus(() => {
      busyRef.current = false;
      latest.current();
    });
  };
}
