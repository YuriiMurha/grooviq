import { isMac, isTypingTarget, printedShortcutLetter, type ShortcutEvent } from "../project/shortcuts";

export type RollAction = "selectAll" | "copy" | "paste" | "duplicate" | "remove" | "quantize";

type RollKey = ShortcutEvent & { defaultPrevented?: boolean; isComposing?: boolean };

/** Unhandled keys in another editor still belong there, even with no selection.
 * The note tools can live in the rack header, outside the roll itself. */
export function acceptsRollShortcut(event: RollKey): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey || isTypingTarget(event.target)) return false;
  const target = event.target as Element | null;
  return !target || target.tagName === "BODY" || target.tagName === "HTML" ||
    !!target.closest?.(".roll, .roll-tools, .toolbar");
}

export function rollShortcutFor(event: RollKey, platform: string): RollAction | null {
  if (!acceptsRollShortcut(event)) return null;
  const mod = isMac(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (mod && !event.altKey) {
    return ({ a: "selectAll", c: "copy", v: "paste", b: "duplicate" } as Record<string, RollAction>)[printedShortcutLetter(event)] ?? null;
  }
  if (event.metaKey || event.ctrlKey) return null;
  if (event.altKey) return event.code === "KeyQ" ? "quantize" : null;
  return event.code === "Delete" || event.code === "Backspace" ? "remove" : null;
}
