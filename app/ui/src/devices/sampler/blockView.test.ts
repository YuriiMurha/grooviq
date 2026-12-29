import { describe, expect, it } from "vitest";
import type { SamplerView } from "../../api/sampler";
import { blockSound, initialFace, moveView, peakRange, sourceFrame, timeFrame, visibleBlocks } from "./blockView";

const view: SamplerView = {
  channel: 8, name: "Kit", bpm: 120, beats: 4, unit: 4, rate: 48000, pattern: 0, revision: "0", quarantined: false,
  trim: { stamp: "7", frames: 48000, start: 0.1, end: 0.9, undo: null }, recipe: null,
};
const cut: SamplerView = {
  ...view,
  recipe: {
    mode: { kind: "one", slice: "9007199254740993" }, start: 500, end: 46000,
    level: 1, fadeIn: 0, fadeOut: 0, tempo: null, key: null,
    slices: [[0, 0, 60], [12000, 16000, 63], [36000, 32000, 61]].map(([start, trigger, key], i) => ({
      start, trigger, key,
      settings: { slice: String(9007199254740992n + BigInt(i)), cents: 100 * i, fadeOut: 0, reverse: false, muted: false, gain: 1 },
    })),
  },
};
const sound = blockSound(cut)!;

describe("Opening the sampler", () => {
  it("uses the source length until there are cuts, including the exact 1.5 second boundary", () => {
    expect(initialFace(blockSound(view))).toBe("sound");
    expect(initialFace(blockSound({ ...view, rate: 32000 }))).toBe("blocks");
    expect(initialFace(sound)).toBe("blocks");
    expect(blockSound({ ...view, rate: null })).toBeNull();
    expect(blockSound({ ...cut, quarantined: true })).toBeNull();
  });

  it("keeps recipe trim separate from legacy values and keeps adjacent large IDs distinct", () => {
    expect(blockSound(view)?.trim).toEqual({ start: 4800, end: 43200 });
    expect(sound.trim).toEqual({ start: 500, end: 46000 });
    expect(sound.playback).toEqual({ mode: "one", id: sound.slices[1].id });
    expect(sound.slices[0].id).not.toBe(sound.slices[1].id);
    expect(sound.slices.map(s => s.key)).toEqual([60, 63, 61]);
  });
});

describe("Time and source coordinates", () => {
  it("keeps the frame under the pointer while zooming and clamps the two scroll extremes", () => {
    const full = { start: 0, end: 48000 };
    const close = moveView(full, 48000, 0, 2, 0.25);
    expect(close).toEqual({ start: 6000, end: 30000 });
    expect(moveView(close, 48000, 0, 0.5, 0.25)).toEqual(full);
    expect(moveView(close, 48000, -1)).toEqual({ start: 0, end: 24000 });
    expect(moveView(close, 48000, 1)).toEqual({ start: 24000, end: 48000 });
    expect(moveView({ start: 0, end: 1 }, 1, 0, 8, 0.5)).toEqual({ start: 0, end: 1 });
    expect(moveView(full, 48000, 0, 10000)).toEqual({ start: 23992, end: 24008 });
  });

  it("uses the trigger intervals for the picture and the source intervals for the peaks", () => {
    expect(sourceFrame(sound, 16000)).toBe(12000);
    expect(sourceFrame(sound, 24000)).toBe(24000);
    expect(timeFrame(sound, 36000)).toBe(32000);
    for (const t of [0, 1712, 16000, 20655, 31999, 32000, 47999, 48000]) {
      expect(timeFrame(sound, sourceFrame(sound, t))).toBeCloseTo(t);
    }
    const center = { start: 16000, end: 32000 };
    expect(visibleBlocks(sound, center, 820)).toMatchObject([{ left: 0, right: 820, slice: { key: 63 } }]);
    expect(peakRange(sound, center, 8000)).toEqual({ start: 12000, end: 36000, bins: 4096 });
    expect(peakRange(sound, { start: 16000.5, end: 16003 }, 820)).toEqual({ start: 12000, end: 12005, bins: 5 });
  });

  it("clips giant zoomed blocks to the viewport without losing the source offsets", () => {
    const zoom = { start: 20000, end: 24000 };
    const [block] = visibleBlocks(sound, zoom, 800);
    expect(block).toMatchObject({ left: 0, right: 800, start: 18000, end: 24000 });
    expect(peakRange(sound, zoom, 800)).toEqual({ start: 18000, end: 24000, bins: 800 });
    expect(peakRange(sound, { start: 0, end: 48000 }, 800)).toBeNull();
  });
});
