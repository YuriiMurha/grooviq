import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { registerGestureCancellation, trackPendingInput } from "../../project/pending";
import { isProjectReplacing, onProjectReplacing } from "../../project/replacement";

/** Only a matching release may consume a draft. Capture can outlive Escape,
 * a window resize, a project transition or the sound that started the drag. */
export function useBlockDrag<T extends { pointer: number }>(identity: string) {
  const held = useRef<T | null>(null);
  const [draft, show] = useState<T | null>(null);
  const finish = useCallback((pointer?: number) => {
    const current = held.current;
    if (!current || (pointer !== undefined && current.pointer !== pointer)) return null;
    held.current = null;
    trackPendingInput(held, false);
    show(null);
    return current;
  }, []);
  useLayoutEffect(() => {
    const cancel = () => { finish(); };
    const lost = (event: PointerEvent) => { if (!event.buttons) finish(event.pointerId); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !finish()) return;
      event.stopPropagation();
      event.preventDefault();
    };
    const off = registerGestureCancellation(cancel);
    const replace = onProjectReplacing(cancel);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("resize", cancel);
    window.addEventListener("pointermove", lost, true);
    return () => {
      off(); replace(); cancel();
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("resize", cancel);
      window.removeEventListener("pointermove", lost, true);
    };
  }, [identity, finish]);

  const update = useCallback((value: T) => {
    if (isProjectReplacing() || (held.current && value.pointer !== held.current.pointer)) return;
    if (!held.current) trackPendingInput(held, true);
    held.current = value;
    show(value);
  }, []);
  const current = useCallback(() => held.current, []);
  return { draft, current, update, finish };
}
