import { expect, it, vi } from "vitest";
import * as bindings from "./bindings";
import { noteCommands } from "./notes";
import { indexCommands } from "./match";

const note = { id: 1, channel: 1, tick: 100, length: 240, velocity: 0.8, key: 60, slide: false };
const state = {
  notes: [note], selected: 0, ready: true, keyboard: false, grid: 240, duplicate: () => {},
  commands: [], expanded: false, amounts: { spread: 10, timing: 20, velocity: 0.1 },
};
const command = (key: string, changes: Partial<NonNullable<Parameters<typeof noteCommands>[1]>>) =>
  noteCommands("Bass", { ...state, ...changes }).find(row => row.id === "roll/" + key)!;

it("allows opening tools but keeps every edit off until notes are visible", () => {
  const closed = noteCommands("Bass");
  for (const key of ["Quantize", "Strum up", "Strum down", "Humanize", "Align notes with steps", "Slide", "Duplicate"]) {
    expect(closed.find(item => item.id === "roll/" + key)!.disabled).toBeTruthy();
  }
  expect(indexCommands(closed, [])("delete tool")[0].disabled).toBeUndefined();
  expect(noteCommands(undefined).every(item => item.disabled)).toBe(true);
});

it("distinguishes all channel notes from the selected subset and rejects no-op transforms", () => {
  expect(command("Quantize", {}).label).toContain("Bass");
  expect(command("Quantize", { selected: 1 }).label).toMatch(/1 selected/);
  expect(command("Quantize", { notes: [{ ...note, tick: 240 }] }).disabled).toBeTruthy();
  expect(command("Quantize", {}).disabled).toBeUndefined();
  expect(command("Duplicate", {}).disabled).toBeTruthy();
  expect(command("Duplicate", { selected: 1 }).disabled).toBeUndefined();
  expect(command("Strum up", {}).disabled).toBeTruthy();
  expect(command("Strum up", { notes: [note, { ...note, id: 2, key: 64 }] }).disabled).toBeUndefined();
  expect(command("Humanize", { ready: false }).disabled).toBeTruthy();
});

const chord = [note, { ...note, id: 2, key: 64 }];
const control = (label: string, active: boolean, disabled = false) => [
  { label, active, disabled, icon: "piano" as const, run: () => {} },
];

it.each([
  ["Humanize", { amounts: { spread: 10, timing: 1, velocity: 0 } }, true],
  ["Humanize", { amounts: { spread: 10, timing: 0, velocity: 1 } }, true],
  ["Humanize", { amounts: { spread: 10, timing: 0, velocity: 0 } }, false],
  ["Strum up", { notes: chord, amounts: { ...state.amounts, spread: 0 } }, false],
  ["Snap to scale", { commands: control("Snap to scale", false, true) }, false],
  ["Snap to scale", { commands: control("Snap to scale", true) }, true],
  ["Align notes with steps", { commands: control("Align notes with steps", false, true) }, false],
  ["Align notes with steps", { commands: control("Align notes with steps", false) }, true],
  ["Paint", { commands: control("Paint", true) }, false],
  ["Paint", { commands: control("Paint", false) }, true],
  ["Paint", { keyboard: true }, true, false],
  ["Paint", { keyboard: false }, true, true],
] as const)("checks %s availability with %j", (key, changes, enabled, shortcut?: boolean) => {
  const row = command(key, changes);
  expect(!row.disabled).toBe(enabled);
  if (shortcut !== undefined) expect(!!row.shortcut).toBe(shortcut);
});

it("checks again after opening notes and never toggles a control reached by name", () => {
  const rows = noteCommands("Bass", undefined, true);
  const run = vi.fn();
  const current = vi.spyOn(bindings, "bindingFor").mockReturnValue({ run, anchor: () => null, disabled: "Busy" });
  try {
    rows.find(row => row.id === "roll/Paint")!.run();
    expect(run).not.toHaveBeenCalled();
    for (const key of ["Ghost notes", "Velocity", "Snap to scale"]) {
      expect(rows.find(row => row.id === "roll/" + key)?.locateOnly).toBe(true);
    }
  } finally { current.mockRestore(); }
});
