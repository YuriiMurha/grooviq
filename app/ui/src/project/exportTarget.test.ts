import { expect, test } from "vitest";
import type { ArrangementPage } from "../api/arrangement";
import { exportLoops, sameTarget, songExtent, type ExportTarget } from "./exportTarget";

const signature = { beats: 4, unit: 4 };
const pattern: ExportTarget = { generation: 1, mode: "pattern", id: 2, name: "Break" };
const song: ExportTarget = { generation: 1, mode: "song", revision: 3, bpm: 120, extent: { ticks: 3840, bars: 1, seconds: 2 } };
const row = { id: 7, name: "Verse", muted: false, track: 1, startTick: 0 };
const clip = { ...row, content: { type: "pattern" as const, pattern: 2, offsetTick: 0, lengthTicks: 3840 } };

test("song length includes leading silence, muted clips and partial bars in the project signature", () => {
  const scene = { clips: [clip, { ...clip, id: 8, startTick: 3840, muted: true }], audioAssets: [] };
  expect(songExtent(scene, 120, signature)).toEqual({ ticks: 7680, bars: 2, seconds: 4 });
  expect(songExtent(scene, 60, { beats: 7, unit: 8 })).toEqual({ ticks: 7680, bars: 3, seconds: 8 });
  expect(songExtent({ clips: [], audioAssets: [] }, 120, signature)).toEqual({ ticks: 0, bars: 0, seconds: 0 });
});

test("trimmed audio uses the source sample rate and the same tick rounding as the Playlist", () => {
  const scene: Pick<ArrangementPage, "clips" | "audioAssets"> = {
    clips: [{ ...row, startTick: 3840, content: { type: "audio", asset: 5, sourceStart: 22050,
      sourceEnd: 66151, reverse: true, fadeIn: 100, fadeOut: 0, gain: 1 } }],
    audioAssets: [{ id: 5, sourceRate: 44100, sourceFrames: 70000, missing: true, originalTempo: null,
      originalKey: null, sample: { path: "beat.wav", file: null } }],
  };
  expect(songExtent(scene, 120, signature).ticks).toBe(5761);
  expect(() => songExtent({ ...scene, audioAssets: [] }, 120, signature)).toThrow();
});

test("a stale source or different playback mode requires another decision", () => {
  expect(sameTarget(pattern, { ...pattern })).toBe(true);
  expect(sameTarget(pattern, { ...pattern, id: 4 })).toBe(false);
  expect(sameTarget(pattern, song)).toBe(false);
  expect(sameTarget(song, { ...song, generation: 2 })).toBe(false);
  expect(sameTarget(song, { ...song, revision: 4 })).toBe(false);
  expect(sameTarget(song, { ...song, bpm: 130 })).toBe(false);
});

test("only pattern exports take the requested repeats", () => {
  expect(exportLoops(song, "8")).toBe(1);
  expect(exportLoops(pattern, "8")).toBe(8);
  expect(exportLoops(pattern, "999")).toBe(16);
  expect(exportLoops(pattern, "")).toBe(1);
});
