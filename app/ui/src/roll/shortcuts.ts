import { isMac, isTypingTarget, printedShortcutLetter, type ShortcutEvent } from "../project/shortcuts";

export type RollAction = "selectAll" | "copy" | "paste" | "duplicate" | "remove" | "quantize";

type RollKey = ShortcutEvent & { defaultPrevented?: boolean; isComposing?: boolean };

type Place = { closest(selector: string): unknown };

export function inOtherEditor(place: Place): boolean {
  if (place.closest(".roll, .panel-roll, .roll-tools, .expand-notes")) return false;
  if (place.closest("[role=menu], [role=listbox], [role=alertdialog], [role=dialog]:not([data-device-window])")) return false;
  return !!place.closest(".panel, .playlist, .pattern-anchor, .mx-workspace-mixer, [data-device-window]");
}

/** Window capture sees the physical panel first. React then delivers the
 * same press or focus to Notes, including its tools in a portal. */
export function ownsNoteEdits(previous: boolean, place: Place | "notes"): boolean {
  return place === "notes" || (previous && !inOtherEditor(place));
}

export function rollShortcutFor(event: RollKey, platform: string): RollAction | null {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey || isTypingTarget(event.target)) return null;
  const mod = isMac(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (mod && !event.altKey) {
    return ({ a: "selectAll", c: "copy", v: "paste", b: "duplicate" } as Record<string, RollAction>)[printedShortcutLetter(event)] ?? null;
  }
  if (event.metaKey || event.ctrlKey) return null;
  if (event.altKey) return event.code === "KeyQ" ? "quantize" : null;
  return event.code === "Delete" || event.code === "Backspace" ? "remove" : null;
}
