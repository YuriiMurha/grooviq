import { useEffect, type RefObject } from "react";

/** A menu or question at a screen point must not linger over a different control. */
export function useContextDismiss(popup: RefObject<HTMLElement | null>, close: () => void, dismissOnWheel = false) {
  useEffect(() => {
    const scope = new AbortController();
    window.addEventListener("blur", close, { signal: scope.signal });
    if (dismissOnWheel) window.addEventListener("wheel", event => {
      if (!popup.current?.contains(event.target as Node)) close();
    }, { capture: true, passive: true, signal: scope.signal });
    return () => scope.abort();
  }, [popup, close, dismissOnWheel]);
}
