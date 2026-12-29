const gestures = "Drag up or down (Shift for fine), scroll or use the arrow keys; double-click resets it.";
const step = ". Click to add a hit, right-click to clear it, drag up or down to change its velocity.";

/** Keep the operation and its modifiers visible when the full explanation won't fit. */
export function compactHint(text: string, name: string, rackControl: string) {
  if (rackControl) return {
    short: rackControl + ". Drag up or down or use the arrow keys. Double-click to reset.",
    narrow: rackControl + ". Drag or ↑↓. Double-click resets.",
  };
  if (text.endsWith(gestures)) {
    const subject = name ? name + ". " : "";
    return {
      short: subject + (name === "Glide" ? "Set slide time. " : "") +
        "Drag or scroll, Shift for fine, arrows to adjust, double-click to reset.",
      narrow: subject + "Drag, scroll or ↑↓. Shift for fine. Double-click resets.",
    };
  }
  if (text.endsWith(step)) {
    const subject = text.slice(0, -step.length);
    return { narrow: subject + ". Click to add, right-click to clear, drag ↕ for velocity." };
  }
  return null;
}
