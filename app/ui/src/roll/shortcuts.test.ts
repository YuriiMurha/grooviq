import { describe, expect, it } from "vitest";
import { inOtherEditor, ownsNoteEdits, rollShortcutFor } from "./shortcuts";
import type { ShortcutEvent } from "../project/shortcuts";

const event = (key: string, code?: string, rest: Partial<ShortcutEvent> = {}): ShortcutEvent => ({
  key, code, metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, repeat: false, target: null, ...rest,
});

describe("roll edit shortcuts", () => {
  it.each([
    ["note grid", [".panel", ".panel-roll"], true],
    ["note tools in the rack title", [".panel", ".panel-rack", ".roll-tools"], true],
    ["top bar", [".toolbar"], null],
    ["status bar", [".status"], null],
    ["empty page", [], null],
    ["menu in a panel", [".panel", "[role=menu]"], null],
    ["listbox in a panel", [".panel", "[role=listbox]"], null],
    ["alert dialog in a panel", [".panel", "[role=alertdialog]"], null],
    ["dialog", [".panel", "[role=dialog]:not([data-device-window])"], null],
    ["Playlist ruler", [".playlist", ".playlist-ruler"], false],
    ["empty Playlist space", [".playlist"], false],
    ["rack", [".panel", ".panel-rack"], false],
    ["pattern picker", [".pattern-anchor"], false],
    ["mixer", [".mx-workspace-mixer", ".mx-panel"], false],
    ["device window", ["[data-device-window]"], false],
  ] as const)("routes a press or focus in the %s", (_, ancestors, expected) => {
    const target = { closest: (selector: string) => selector.split(",").some(s => ancestors.some(a => a === s.trim())) };
    for (const previous of [true, false]) {
      const captured = ownsNoteEdits(previous, target);
      const next = ancestors.some(a => a === ".panel-roll" || a === ".roll-tools") ? ownsNoteEdits(captured, "notes") : captured;
      expect(next).toBe(expected ?? previous);
    }
  });

  it("recognizes focus already inside the inline roll before a new focus event", () => {
    const ancestors = new Set([".panel", ".panel-rack", ".roll"]);
    expect(inOtherEditor({ closest: selector => selector.split(",").some(s => ancestors.has(s.trim())) })).toBe(false);
  });

  it("ignores handled keys and composition while Notes owns edits", () => {
    const remove = event("Delete", "Delete", { ctrlKey: false });
    expect(rollShortcutFor({ ...remove, target: { tagName: "BODY" } }, "Win32")).toBe("remove");
    expect(rollShortcutFor({ ...remove, defaultPrevented: true }, "Win32")).toBeNull();
    expect(rollShortcutFor({ ...remove, isComposing: true }, "Win32")).toBeNull();
  });

  for (const platform of ["Win32", "MacIntel"]) {
    const mod = platform === "MacIntel" ? { metaKey: true, ctrlKey: false } : { ctrlKey: true };
    for (const [letter, code, action] of [["a", "KeyQ", "selectAll"], ["c", "KeyI", "copy"], ["v", "Period", "paste"], ["b", "KeyX", "duplicate"]] as const) {
      it(`${platform} printed ${letter} wins`, () => {
        expect(rollShortcutFor(event(letter, code, mod), platform)).toBe(action);
        expect(rollShortcutFor(event(letter.toUpperCase(), code, mod), platform)).toBe(action);
        expect(rollShortcutFor(event("q", `Key${letter.toUpperCase()}`, mod), platform)).toBeNull();
        for (const key of ["я", "Dead", "Unidentified", ".", "", "ſ", "K", "aa", "a\n"]) {
          expect(rollShortcutFor(event(key, `Key${letter.toUpperCase()}`, mod), platform)).toBe(action);
        }
        for (const code of [undefined, "keyA", "Keya", "KeyAA", "Key", "XKeyA", "KeyAextra", `Key${letter.toUpperCase()}\n`]) {
          expect(rollShortcutFor(event("Dead", code, mod), platform)).toBeNull();
        }
        for (const rest of [{ repeat: true }, { shiftKey: true }, { altKey: true }, { ctrlKey: true, metaKey: true }, { target: { tagName: "INPUT" } }, { target: { isContentEditable: true } }, { target: { closest: () => ({}) } }]) {
          expect(rollShortcutFor(event(letter, code, { ...mod, ...rest }), platform)).toBeNull();
        }
      });
    }
    it(`${platform} preserves physical quantize and delete`, () => {
      expect(rollShortcutFor(event("œ", "KeyQ", { ctrlKey: false, altKey: true }), platform)).toBe("quantize");
      expect(rollShortcutFor(event("q", "KeyA", { ctrlKey: false, altKey: true }), platform)).toBeNull();
      for (const code of ["Delete", "Backspace"]) expect(rollShortcutFor(event("", code, { ctrlKey: false }), platform)).toBe("remove");
      expect(rollShortcutFor(event("a", "KeyA", { ctrlKey: false }), platform)).toBeNull();
      expect(rollShortcutFor(event("a", "KeyA", platform === "MacIntel" ? { ctrlKey: true } : { ctrlKey: false, metaKey: true }), platform)).toBeNull();
    });
  }
});
