import { registerGestureCancellation } from "../project/pending";
import { modalIsOpen } from "../project/shortcuts";

/** Canvas gestures prevent native focus, so the key can land on a tool or
 * the grid. Claim it before the grid clears selection or closes the row. */
export function registerRollCancellation(cancel: () => boolean) {
  const unregister = registerGestureCancellation(cancel);
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || modalIsOpen()) return;
    if (cancel()) event.preventDefault();
  };
  window.addEventListener("keydown", escape, true);
  return () => {
    window.removeEventListener("keydown", escape, true);
    unregister();
  };
}
