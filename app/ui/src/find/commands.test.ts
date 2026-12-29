import { expect, it } from "vitest";
import { modShortcut, shortcutFor, shortcutLabel } from "../project/shortcuts";

const key = { key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, target: null };

it("leaves Find to the search host and protects AltGr input", () => {
  expect(modShortcut(key, "MacIntel")).toBe("find");
  expect(shortcutFor(key, "MacIntel")).toBeNull();
  expect(modShortcut({ ...key, altKey: true }, "MacIntel")).toBeNull();
  expect(modShortcut({ ...key, metaKey: false, ctrlKey: true, altKey: true }, "Win32")).toBeNull();
});

it.each([
  ["find", "MacIntel", "⌘K"],
  ["find", "Win32", "Ctrl+K"],
  ["saveAs", "MacIntel", "⇧⌘S"],
  ["redo", "MacIntel", "⇧⌘Z"],
] as const)("formats %s on %s", (action, platform, label) => {
  expect(shortcutLabel(action, platform)).toBe(label);
});
