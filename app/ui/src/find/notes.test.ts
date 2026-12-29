import { expect, it } from "vitest";
import { noteCommands } from "./notes";
import { indexCommands } from "./match";

const note = { id: 1, channel: 1, tick: 100, length: 240, velocity: 0.8, key: 60, slide: false };
const state = {
  notes: [note], selected: 0, ready: true, keyboard: false, grid: 240, duplicate: () => {},
  commands: [], expanded: false, amounts: { spread: 10, timing: 20, velocity: 0.1 },
};
const command = (key: string, changes: Partial<typeof state>) =>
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
  expect(command("Humanize", { amounts: { spread: 10, timing: 0, velocity: 0 } }).disabled).toBeTruthy();
  expect(command("Humanize", { ready: false }).disabled).toBeTruthy();
});
