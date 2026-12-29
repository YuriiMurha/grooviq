import { registerGestureCancellation } from "../project/pending";
import { modalIsOpen } from "../project/shortcuts";

type RollPointer = { surface: HTMLCanvasElement; pointerId: number };

export function captureRollPointer(surface: HTMLCanvasElement, pointerId: number) {
  try {
    surface.setPointerCapture(pointerId);
    return surface.hasPointerCapture(pointerId);
  } catch {
    return false;
  }
}

/** Canvas gestures prevent native focus, so the key can land on a tool or
 * the grid. Claim it before the grid clears selection or closes the row. */
export function registerRollCancellation(cancel: () => boolean, owner: { readonly current: RollPointer | null }) {
  const unregister = registerGestureCancellation(cancel);
  // Capture can be released before its first move, without a lostpointercapture
  // event. The next event may arrive outside the canvas. A captured pointerup
  // still belongs to the canvas even beyond the window edge.
  const checkCapture = (event: PointerEvent) => {
    const held = owner.current;
    if (!held || event.pointerId !== held.pointerId) return;
    if (event.type === "pointercancel" || !held.surface.hasPointerCapture(held.pointerId)) cancel();
  };
  const blur = () => {
    const held = owner.current;
    cancel();
    if (held?.surface.hasPointerCapture(held.pointerId)) held.surface.releasePointerCapture(held.pointerId);
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || modalIsOpen()) return;
    if (cancel()) event.preventDefault();
  };
  window.addEventListener("keydown", escape, true);
  window.addEventListener("blur", blur);
  const events = ["pointermove", "pointerup", "pointercancel", "lostpointercapture"] as const;
  for (const type of events) window.addEventListener(type, checkCapture, true);
  return () => {
    for (const type of events) window.removeEventListener(type, checkCapture, true);
    window.removeEventListener("blur", blur);
    window.removeEventListener("keydown", escape, true);
    unregister();
  };
}
