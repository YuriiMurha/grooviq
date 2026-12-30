import { modActions, modKeys, recordKey, type ModAction } from "../find/commands";

export type Action = "playStop" | "record" | "undo" | "redo" | "new" | "open" | "save" | "saveAs" | "export";
/** The project actions: the menu's items and what `perform` takes. */
export type MenuAction = Exclude<Action, "playStop" | "record" | "undo" | "redo">;

/** The part of a `KeyboardEvent` the shortcuts read (so tests need no DOM). */
export interface ShortcutEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat: boolean;
  target:
    | EventTarget
    | { tagName?: string; type?: string; isContentEditable?: boolean; closest?: unknown }
    | null;
}

/** True on macOS, where Mod is Cmd. */
export function isMac(platform: string): boolean {
  return /^mac/i.test(platform) || /iphone|ipad/i.test(platform);
}

/** Inputs whose type takes typed text (an input with no type is text too). */
const TEXT_INPUTS = new Set(["", "text", "number", "search", "email", "url", "tel", "password"]);

/** Text goes here, so Space is a space, not play. Only text entry counts: a slider, a select or
 * a button keeps Space as play/stop. A button inside a menu or dialog needs Space to press
 * itself, except in a device window (`data-device-window`), where Space plays and stops and the
 * typing keyboard plays that window's channel. A non-modal editor can pass project keys (panel
 * shortcuts and history) through while keeping Space on its buttons. Text fields take both. */
export function isTypingTarget(target: ShortcutEvent["target"], purpose: "typing" | "project" = "typing"): boolean {
  const el = target as {
    tagName?: string;
    type?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  } | null;
  if (!el) return false;
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" && TEXT_INPUTS.has((el.type ?? "").toLowerCase())) return true;
  if (tag === "TEXTAREA") return true;
  if (el.isContentEditable) return true;
  const box = el.closest?.("[role='menu'], [role='dialog'], [role='alertdialog'], [role='listbox']") as
    | { hasAttribute?: (name: string) => boolean }
    | null
    | undefined;
  // A device window is a floating editor, not a dialog to answer: the keys go on playing there.
  if (!box || box.hasAttribute?.("data-device-window")) return false;
  return !(purpose === "project" && box.hasAttribute?.("data-project-keys"));
}

/** Printed ASCII letters win; only other delivered keys use an exact physical KeyX. */
export function printedShortcutLetter(event: Pick<ShortcutEvent, "key" | "code">): string {
  if (/^[a-zA-Z]$/.test(event.key)) return event.key.toLowerCase();
  return /^Key([A-Z])$/.exec(event.code ?? "")?.[1]?.toLowerCase() ?? "";
}

export function modShortcut(event: ShortcutEvent, platform: string): ModAction | null {
  if (event.altKey || !(isMac(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return null;
  const letter = printedShortcutLetter(event).toUpperCase();
  if (letter === "Y" && !event.shiftKey && !isMac(platform)) return "redo";
  return modActions.get((event.shiftKey ? "Shift+" : "") + letter) ?? null;
}

/** The action a key press asks for, or `null`. Mod is Cmd on macOS and Ctrl elsewhere; the
 * other of the two never counts as Mod. Space (alone, not held down) is play/stop unless the
 * person is typing. R alone is record, but only while the typing keyboard is off (it plays a
 * note then). Mod+Z undoes a note change and Mod+Shift+Z (Ctrl+Y off macOS) redoes it, except
 * in a text field, which undoes its own typing. */
export function shortcutFor(event: ShortcutEvent, platform: string, typingKeyboard = false): Action | null {
  if (event.altKey) return null;
  if (event.metaKey || event.ctrlKey) {
    const action = modShortcut(event, platform);
    if ((action === "undo" || action === "redo") && isTypingTarget(event.target, "project")) return null;
    return action === "find" ? null : action;
  }
  if (event.shiftKey || event.repeat || isTypingTarget(event.target)) return null;
  if (event.key === " ") return "playStop";
  if (event.key.toLowerCase() === recordKey.toLowerCase() && !typingKeyboard) return "record";
  return null;
}

/** How a shortcut is written in the menu: "⌘N" on macOS, "Ctrl+N" elsewhere. */
export function shortcutLabel(action: ModAction, platform: string): string {
  const key = modKeys[action];
  if (!isMac(platform)) return `Ctrl+${key}`;
  return key.startsWith("Shift+") ? `⇧⌘${key.slice(6)}` : `⌘${key}`;
}

/** A modal dialog is open: shortcuts, the typing keyboard and dropped files stand aside. */
export function modalIsOpen(): boolean {
  return typeof document !== "undefined" && document.querySelector("[aria-modal='true']") !== null;
}
