import { expect, it } from "vitest";
import { MAX_SONG_TICKS } from "../geometry";
import { viewport } from "../viewport";
import { audioDropPreview, dropClientPoint, hitAudioDrop, type DropPlatform } from "./dropPosition";

const platforms: DropPlatform[] = ["macos", "windows", "linux"];

it.each(platforms)("converts native drop points on %s at DPR 1 and 2", (platform) => {
  const raw = { x: 401, y: 241 };
  expect(dropClientPoint(raw, 1, platform)).toEqual({ x: 401, y: 241 });
  expect(dropClientPoint(raw, 2, platform)).toEqual(platform === "windows" ? { x: 200.5, y: 120.5 } : raw);
});

const rect = { left: 40, top: 100, width: 200, height: 192 };
const view = viewport(200, 192, 0, 0, 192, 3840);
const tracks = [{ id: 9 }, { id: 3 }, { id: 51 }];
const quantum = 480;

it.each([
  { x: 39, y: 100 }, { x: 240, y: 100 }, { x: 40, y: 99 }, { x: 40, y: 292 },
])("rejects a drop outside the canvas at $x, $y", (point) => {
  expect(hitAudioDrop(point, rect, view, tracks, quantum)).toBeNull();
});

it("snaps either side of the midpoint and preserves a grid line", () => {
  expect(hitAudioDrop({ x: 51.9, y: 100 }, rect, view, tracks, quantum)).toEqual({ track: 9, startTick: 0 });
  expect(hitAudioDrop({ x: 52, y: 100 }, rect, view, tracks, quantum)).toEqual({ track: 9, startTick: 480 });
  expect(hitAudioDrop({ x: 64, y: 100 }, rect, view, tracks, quantum)).toEqual({ track: 9, startTick: 480 });
});

it("uses the scrolled viewport and returns the last real track ID", () => {
  const scrolled = viewport(200, 192, 24, 64, 192, 3840);
  expect(hitAudioDrop({ x: 40, y: 227.9 }, rect, scrolled, tracks, quantum)).toEqual({ track: 51, startTick: 480 });
  expect(hitAudioDrop({ x: 40, y: 228 }, rect, scrolled, tracks, quantum)).toBeNull();
});

it("keeps the final grid slot inside the song and rejects drops at or past the horizon", () => {
  const atEnd = { ...view, scrollTick: MAX_SONG_TICKS - 480 };
  expect(hitAudioDrop({ x: 63, y: 100 }, rect, atEnd, tracks, quantum))
    .toEqual({ track: 9, startTick: MAX_SONG_TICKS - 480 });
  expect(hitAudioDrop({ x: 64, y: 100 }, rect, atEnd, tracks, quantum)).toBeNull();
  expect(hitAudioDrop({ x: 65, y: 100 }, rect, atEnd, tracks, quantum)).toBeNull();
});

it("marks only the onset for an unknown file and uses decoded duration for a known sound", () => {
  const rows = [{ id: 8, color: 2 }, { id: 5, color: 4 }];
  const target = { track: 8, startTick: 960 };
  const lanes = [[{ startTick: 1920, lengthTicks: 3840 }], []];
  for (const width of [0.05, 0.2]) {
    expect(audioDropPreview(target, rows, lanes, width, 120).clip).toMatchObject({
      startTick: 960, trackIndex: 0, lengthTicks: 2 / width,
    });
  }
  expect(audioDropPreview(target, rows, lanes, 0.05, 120, "Kick", 4000 / 8000).clip)
    .toMatchObject({ startTick: 960, trackIndex: 0, lengthTicks: 960, ink: 2 });
  expect(audioDropPreview(target, rows, lanes, 0.05, 120, "Kick", 4001 / 8000).clip)
    .toMatchObject({ startTick: 960, trackIndex: 1, lengthTicks: 961, ink: 4 });
  expect(audioDropPreview(target, rows, [lanes[0], lanes[0]], 0.05, 120, "Kick", 1).clip)
    .toMatchObject({ startTick: 960, trackIndex: 2, lengthTicks: 1920, ink: 0 });
});

it("refuses a known span past the song end or without a free row below the target", () => {
  const rows = Array.from({ length: 256 }, (_, id) => ({ id, color: 2 }));
  const lanes = rows.map(() => [{ startTick: 1919, lengthTicks: 1 }]);
  lanes[0] = [];
  const preview = (startTick: number) => audioDropPreview({ track: 1, startTick }, rows, lanes, 0.05, 120, "Kick", 1);
  expect(preview(0)).toEqual({ clip: null, reason: "trackLimit" });
  expect(preview(MAX_SONG_TICKS - 1920).clip?.trackIndex).toBe(1);
  expect(preview(MAX_SONG_TICKS - 1919)).toEqual({ clip: null, reason: "songEnd" });
});

it("checks tempo precision, the song end, full tracks and inconsistent preview lanes", () => {
  const target = { track: 9, startTick: MAX_SONG_TICKS - 8025 };
  const rows = [{ id: 9, color: 2 }];
  // At five seconds, 100.3 BPM gives 8024 ticks in f64 but 8025 at project precision.
  expect(audioDropPreview(target, rows, [[]], 0.05, 100.3, "Bell", 5).clip).toMatchObject({ lengthTicks: 8025 });
  expect(audioDropPreview({ ...target, startTick: target.startTick + 1 }, rows, [[]], 0.05, 100.3, "Bell", 5))
    .toEqual({ clip: null, reason: "songEnd" });
  expect(audioDropPreview(target, rows, [], 0.05, 100.3, "Bell", 5)).toEqual({ clip: null });
  const full = Array.from({ length: 256 }, (_, i) => ({ id: i + 9, color: 2 }));
  expect(audioDropPreview(target, full, full.map(() => [{ startTick: target.startTick, lengthTicks: 1 }]),
    0.05, 100.3, "Bell", 5)).toEqual({ clip: null, reason: "trackLimit" });
});
