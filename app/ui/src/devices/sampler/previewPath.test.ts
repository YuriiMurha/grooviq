import { expect, it } from "vitest";
import type { BlockSound } from "./blocks";
import { previewPass, previewPath } from "./previewPath";
import { timeFrame } from "./blockView";

const loop: BlockSound = {
  stamp: "7:1:0:1", frames: 48000, rate: 48000, bpm: 120, playback: { mode: "slices" },
  trim: { start: 0, end: 48000 },
  slices: [[0, 0], [12000, 18000], [30000, 36000]].map(([start, trigger], i) => ({
    start, trigger, id: String(i), key: 60 + i, cents: 0, gain: 1, muted: false, reverse: i === 1, fadeOut: 0,
  })),
};
const path = (sound: BlockSound, reverse = false, original = false) =>
  previewPath(sound, { reverse: Number(reverse), tune: 0, fine: 0 }, original, 120, 3840, 16);

it("uses the source in Original, skipping gaps between moved blocks", () => {
  const dry = path(loop, true, true);
  expect(dry.frame(0)).toBe(0);
  expect(dry.frame(0.25)).toBe(12000);
  expect(timeFrame(loop, dry.frame(0.25)!)).toBe(18000);
  expect(dry.frame(1)).toBeNull();
});

it("follows the head and tail of a reversed slice and hides the cursor in silence", () => {
  const edited = path(loop);
  expect(edited.frame(0.125)).toBe(6000);
  expect(edited.frame(0.25)).toBeNull();
  expect(edited.frame(0.375)).toBe(29999);
  expect(edited.frame(0.5)).toBe(23999);
  expect(edited.frame(0.75)).toBe(30000);
  expect(path(loop, true).frame(0.5)).toBe(18000);
  const fast = { ...loop, slices: loop.slices.map(s => ({ ...s, cents: 1200 })) };
  expect(path(fast).frame(0.0625)).toBe(6000);
  expect(path(fast).frame(0.125)).toBeNull();
});

it("maps One only through its assigned trim, and Whole through the reversed pass", () => {
  const one = path({ ...loop, playback: { mode: "one", id: "1" }, trim: { start: 18000, end: 24000 } });
  expect(one.frame(0)).toBe(23999);
  expect(one.frame(0.5)).toBe(20999);
  const whole = path({ ...loop, playback: { mode: "whole" } }, true);
  expect(whole.frame(0)).toBe(41999);
  expect(whole.frame(0.5)).toBe(24000);
  expect(whole.frame(0.7)).toBeNull();
});

it("accounts for trimmed endpoints, inner mutes, zero levels and the assigned slice", () => {
  const trimmed = { ...loop, trim: { start: 3000, end: 33000 } };
  expect(path(trimmed).frame(0)).toBe(3000);
  expect(path(trimmed).frame(0.5)).toBe(26999);
  const quiet = { ...loop, slices: loop.slices.map((s, i) => ({ ...s, muted: i !== 0 })) };
  expect(path(quiet).frame(0.5)).toBeNull();
  expect(path(quiet).reason).toBeFalsy();
  expect(path({ ...quiet, playback: { mode: "one", id: "1" } }).reason).toBeTruthy();
  const silent = { ...quiet, slices: quiet.slices.map(s => ({ ...s, gain: 0 })) };
  expect(path(silent).reason).toBeTruthy();
  expect(path(silent, false, true).reason).toBeFalsy();
  expect(path({ ...silent, playback: { mode: "whole" } }).reason).toBeTruthy();
});

it("uses the song rate for triggered voices and the source grid for their onsets", () => {
  const song = previewPath(loop, { tune: 12 }, false, 120, 3840, 16);
  expect(song.frame(0.0625)).toBe(6000);
  expect(song.frame(0.125)).toBeNull();
  const slower = previewPath(loop, {}, false, 60, 3840, 16);
  expect(slower.frame(0.0625)).toBe(6000);
  expect(slower.frame(0.375)).toBe(29999);
  const over = { ...loop, frames: 96600, trim: { start: 0, end: 96600 }, slices: loop.slices.slice(0, 1) };
  expect(previewPath(over, {}, false, 120, 3840, 16).frame(0.5)).toBe(48000);
  expect(previewPath(over, {}, false, 120, 3840, 32).frame(0.5)).toBe(48300);
});

it("applies Fine in cents and rounds the next trigger to the nearest tick", () => {
  expect(previewPath(loop, { fine: 50 }, false, 120, 3840, 16).frame(0.125)).toBe(6175);
  const shifted = path({ ...loop, slices: loop.slices.map((s, i) => i === 1 ? { ...s, trigger: 18013 } : s) });
  // 25 frames per tick. The reverse hit begins at tick 721, not 720.
  expect(shifted.frame(720 / 1920)).toBeNull();
  expect(shifted.frame(721 / 1920)).toBe(29999);
});

it("keeps a short last hit that starts exactly on the next bar", () => {
  const sound = { ...loop, frames: 96600, trim: { start: 0, end: 96600 }, slices: [
    loop.slices[0], { ...loop.slices[0], id: "1", key: 61, start: 96000, trigger: 96000 },
  ] };
  expect(path(sound).frame(0.999)).toBe(96503);
});

it("uses live voice controls immediately but takes a new schedule only on an edited Repeat pass", () => {
  const initial = { sound: loop, bpm: 120, bar: 3840, steps: 16 };
  const next = { ...initial, bpm: 60, steps: 32 };
  const pass = previewPass(initial, {}, false, true);
  expect(pass.frame(0.875)).toBe(36000);
  pass.update(next, { fine: 50 });
  expect(pass.frame(0.125)).toBe(6175);
  pass.update(next, { tune: 1 });
  expect(pass.frame(0.125)).toBe(6356);
  pass.update(next, { tune: 2 });
  expect(pass.frame(0.125)).toBe(6734);
  pass.update(next, { reverse: 1 });
  expect(pass.frame(0.125)).toBe(5999);
  const edited = { ...next, sound: { ...loop, stamp: "7:1:0:2", frames: 96600, trim: { start: 0, end: 96600 },
    slices: loop.slices.slice(0, 1) } };
  pass.update(edited, {});
  expect(pass.frame(0.5)).toBe(23999);
  pass.update({ ...edited, bpm: 120, steps: 16 }, {});
  expect(pass.frame(0.5)).toBe(23999);
  expect(pass.frame(0.25)).toBe(48300);
});
