import { expect, it } from "vitest";
import { MAX_SONG_TICKS } from "./geometry";
import { patternDropPosition } from "./patternDrop";
import { viewport } from "./viewport";

const rect = { left: 20, top: 100, width: 400, height: 128 };

it("snaps in the scrolled and zoomed viewport, including the first new track row", () => {
  const view = viewport(800, 256, 92, 80, 384, 3840);
  expect(patternDropPosition({ x: 67, y: 137 }, rect, view, 2, 960, 3840))
    .toEqual({ startTick: 1920, trackIndex: 2 });
});

it("keeps a full bar inside the song horizon and targets the last existing row at the track cap", () => {
  const view = viewport(800, 256, (MAX_SONG_TICKS - 960) / 10, 254 * 64, 384, 3840);
  expect(patternDropPosition({ x: 60, y: 197 }, rect, view, 256, 960, 3840))
    .toEqual({ startTick: 38_396_160, trackIndex: 255 });
});
