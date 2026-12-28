import { expect, it } from "vitest";
import { MAX_SONG_TICKS } from "./geometry";
import { patternDropPosition, patternPlacement } from "./patternDrop";
import { viewport } from "./viewport";

const rect = { left: 20, top: 100, width: 400, height: 128 };

it("snaps in the scrolled and zoomed viewport, including the first new track row", () => {
  const view = viewport(800, 256, 92, 80, 384, 3840);
  expect(patternDropPosition({ x: 67, y: 137 }, rect, view, [[], []], 960, 3840, 16))
    .toMatchObject({ startTick: 1920, trackIndex: 2, lengthTicks: 3840 });
});

it.each([
  { steps: 4, barTicks: 3840, lengthTicks: 3840 },
  { steps: 16, barTicks: 3840, lengthTicks: 3840 },
  { steps: 17, barTicks: 3840, lengthTicks: 7680 },
  { steps: 64, barTicks: 3840, lengthTicks: 15360 },
  { steps: 13, barTicks: 2880, lengthTicks: 5760 }, // 3/4
])("rounds $steps steps up to whole $barTicks-tick bars", ({ steps, barTicks, lengthTicks }) => {
  const view = viewport(800, 256, 0, 0, 384, barTicks);
  expect(patternDropPosition({ x: 20, y: 100 }, rect, view, [[]], barTicks / 4, barTicks, steps).lengthTicks)
    .toBe(lengthTicks);
});

it("keeps the full rounded clip inside the song horizon and targets the last existing row at the track cap", () => {
  const view = viewport(800, 256, (MAX_SONG_TICKS - 960) / 10, 254 * 64, 384, 3840);
  expect(patternDropPosition({ x: 60, y: 197 }, rect, view, Array.from({ length: 256 }, () => []), 960, 3840, 17))
    .toMatchObject({ startTick: MAX_SONG_TICKS - 7680, trackIndex: 255, lengthTicks: 7680 });
});

const span = (startTick: number, lengthTicks = 960) => ({ startTick, lengthTicks });

it("keeps a full pattern between touching neighbours, including an unsorted earlier clip", () => {
  const lanes = [[span(4800), span(0)]];
  expect(patternPlacement(1120, 0, lanes, 960, 3840, 16)).toEqual({
    startTick: 960, lengthTicks: 3840, requestedTrack: 0, trackIndex: 0, dragEnd: 4800,
  });
});

it("uses the nearest free track below and remembers the first obstacle on the pressed track", () => {
  const lanes = [[], [span(6500), span(2010), span(5000)], [span(930)], [], []];
  expect(patternPlacement(960, 1, lanes, 960, 3840, 24)).toEqual({
    startTick: 960, lengthTicks: 7680, requestedTrack: 1, trackIndex: 3, dragEnd: 2010,
  });
  expect(patternPlacement(960, 1, [[], [span(1200)], [], []], 960, 3840, 16).trackIndex).toBe(2);
});

it("adds just one final track, or reports no room at the track limit", () => {
  const full = Array.from({ length: 256 }, () => [span(2400)]);
  expect(patternPlacement(0, 1, full.slice(0, 255), 960, 3840, 16).trackIndex).toBe(255);
  expect(patternPlacement(0, 1, full, 960, 3840, 16)).toMatchObject({ trackIndex: null, dragEnd: 2400 });
  full[255] = [];
  expect(patternPlacement(0, 1, full, 960, 3840, 16).trackIndex).toBe(255);
});

it("checks the whole interval after clamping the pattern at the song end", () => {
  const lanes = [[span(MAX_SONG_TICKS - 1, 1)], [span(MAX_SONG_TICKS - 7681, 1)]];
  expect(patternPlacement(MAX_SONG_TICKS, 0, lanes, 960, 3840, 17)).toMatchObject({
    startTick: MAX_SONG_TICKS - 7680, lengthTicks: 7680, requestedTrack: 0, trackIndex: 1,
  });
});
