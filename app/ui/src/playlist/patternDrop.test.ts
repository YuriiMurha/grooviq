import { expect, it } from "vitest";
import { MAX_SONG_TICKS } from "./geometry";
import { patternDropPosition } from "./patternDrop";
import { viewport } from "./viewport";

const rect = { left: 20, top: 100, width: 400, height: 128 };

it("snaps in the scrolled and zoomed viewport, including the first new track row", () => {
  const view = viewport(800, 256, 92, 80, 384, 3840);
  expect(patternDropPosition({ x: 67, y: 137 }, rect, view, 2, 960, 3840, 16))
    .toEqual({ startTick: 1920, trackIndex: 2, lengthTicks: 3840 });
});

it.each([
  { steps: 4, barTicks: 3840, lengthTicks: 3840 },
  { steps: 16, barTicks: 3840, lengthTicks: 3840 },
  { steps: 17, barTicks: 3840, lengthTicks: 7680 },
  { steps: 64, barTicks: 3840, lengthTicks: 15360 },
  { steps: 13, barTicks: 2880, lengthTicks: 5760 }, // 3/4
])("rounds $steps steps up to whole $barTicks-tick bars", ({ steps, barTicks, lengthTicks }) => {
  const view = viewport(800, 256, 0, 0, 384, barTicks);
  expect(patternDropPosition({ x: 20, y: 100 }, rect, view, 1, barTicks / 4, barTicks, steps).lengthTicks)
    .toBe(lengthTicks);
});

it("keeps the full rounded clip inside the song horizon and targets the last existing row at the track cap", () => {
  const view = viewport(800, 256, (MAX_SONG_TICKS - 960) / 10, 254 * 64, 384, 3840);
  expect(patternDropPosition({ x: 60, y: 197 }, rect, view, 256, 960, 3840, 17))
    .toEqual({ startTick: MAX_SONG_TICKS - 7680, trackIndex: 255, lengthTicks: 7680 });
});
