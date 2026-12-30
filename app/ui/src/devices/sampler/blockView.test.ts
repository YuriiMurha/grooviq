import { describe, expect, it } from "vitest";
import type { SamplerView } from "../../api/sampler";
import { blockSound, initialFace, moveView, peakRanges, sourceFrame, audibleStart, knifeFrame, timeFrame, visibleBlocks } from "./blockView";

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

  it("keeps the original scale, clips early tails and pins lost markers to the next trigger", () => {
    expect(sourceFrame(sound, 16000)).toBe(12000);
    expect(sourceFrame(sound, 24000)).toBe(20000);
    expect(sourceFrame(sound, 14000)).toBe(12000);
    expect(timeFrame(sound, 20000)).toBe(24000);
    expect(timeFrame(sound, 28000)).toBe(32000);
    expect(timeFrame(sound, 35000)).toBe(32000);
    expect(timeFrame(sound, 36000)).toBe(32000);
    for (const t of [0, 1712, 11999, 16000, 20655, 31999, 32000, 43999, 48000]) {
      expect(timeFrame(sound, sourceFrame(sound, t))).toBeCloseTo(t);
    }
    const center = { start: 16000, end: 32000 };
    expect(visibleBlocks(sound, center, 820)).toMatchObject([{ left: 0, right: 820, slice: { key: 63 } }]);
    expect(peakRanges(sound, center, 8000)).toEqual([{ start: 12000, end: 28000, bins: 4096 }]);
    expect(peakRanges(sound, { start: 16000.5, end: 16003 }, 820)).toEqual([{ start: 12000, end: 12003, bins: 3 }]);
  });

  it("leaves silence in the slot and requests no peaks when zoomed into just the gap", () => {
    const window = { start: 0, end: 48000 };
    expect(visibleBlocks(sound, window, 480)).toMatchObject([
      { left: 0, right: 160, waveRight: 120, start: 0, end: 12000 },
      { left: 160, right: 320, waveRight: 320, start: 12000, end: 28000 },
      { left: 320, right: 480, waveRight: 440, start: 36000, end: 48000 },
    ]);
    const silent = { start: 12001, end: 16000 };
    expect(visibleBlocks(sound, silent, 800)).toMatchObject([{ left: 0, right: 800, waveRight: 0 }]);
    expect(peakRanges(sound, silent, 800)).toEqual([]);
    expect(peakRanges(sound, { start: 10000, end: 15999 }, 800)).toEqual([{ start: 10000, end: 12000, bins: 800 }]);
  });

  it("uses the audible tail of a clipped reversed slice while cuts keep their ruler position", () => {
    const reversed = { ...sound, slices: sound.slices.map((s, i) => ({ ...s, reverse: i === 1 })) };
    const [block] = visibleBlocks(reversed, { start: 16000, end: 32000 }, 160);
    expect(block).toMatchObject({ start: 20000, end: 36000, waveRight: 160 });
    expect(sourceFrame(reversed, 17000)).toBe(21000);
    expect(timeFrame(reversed, 21000)).toBe(17000);
    expect(knifeFrame(reversed, 17000)).toBe(13000);
    expect(audibleStart(reversed, 13000)).toBe(false);
    expect(audibleStart(reversed, 21000)).toBe(false);
    expect(audibleStart(reversed, 36000)).toBe(true);
    expect(visibleBlocks(reversed, { start: 29000, end: 30000 }, 160)[0]).toMatchObject({ start: 33000, end: 34000 });
  });

  it("does not spend zoom bins on hidden tails", () => {
    expect(peakRanges(sound, { start: 31900, end: 32100 }, 800)).toEqual([
      { start: 27900, end: 28000, bins: 100 }, { start: 36000, end: 36100, bins: 100 },
    ]);
  });

  // RegionBank::prepare_trimmed in Whole, with a frame ramp through continuous.
  it.each([
    [0, 96000, 0, 96000, 24000, 48000],
    [0, 30000, 0, 24000, 6000, 30000],
    [10000, 96000, 10000, 96000, 34000, 48000],
  ])("keeps grips forward while drawing the reversed trim %i–%i", (start, end, a, b, lo, hi) => {
    const reversed = { ...sound, frames: 96000, trim: { start, end }, slices: [
      { ...sound.slices[0], reverse: true }, { ...sound.slices[1], start: 48000, trigger: 24000 },
    ] };
    expect([start, end].map(s => timeFrame(reversed, s, "trim"))).toEqual([a, b]);
    expect(sourceFrame(reversed, a, "trim")).toBe(start);
    expect(visibleBlocks(reversed, { start: a, end: 24000 }, 100)[0]).toMatchObject({ start: lo, end: hi });
    expect(timeFrame(reversed, lo)).toBe(a);
  });

  it("uses a single bin budget across adjacent unshifted blocks", () => {
    const plain = { ...sound, slices: sound.slices.map(s => ({ ...s, trigger: s.start })) };
    expect(peakRanges(plain, { start: 800, end: 43000 }, 513)).toEqual([{ start: 800, end: 43000, bins: 513 }]);
  });

  it("keeps a short reverse wave in the first part of a longer slot", () => {
    const reversed = { ...sound, slices: sound.slices.map(s => ({ ...s, reverse: true })) };
    expect(visibleBlocks(reversed, { start: 0, end: 16000 }, 160)[0]).toMatchObject({ start: 0, end: 12000, waveRight: 120 });
  });

  it("excludes the first hidden frame from the hit marks", () => {
    expect(audibleStart(sound, 27999)).toBe(true);
    expect(audibleStart(sound, 28000)).toBe(false);
  });

  it("clips giant zoomed blocks to the viewport without losing the source offsets", () => {
    const zoom = { start: 20000, end: 24000 };
    const [block] = visibleBlocks(sound, zoom, 800);
    expect(block).toMatchObject({ left: 0, right: 800, start: 16000, end: 20000 });
    expect(peakRanges(sound, zoom, 800)).toEqual([{ start: 16000, end: 20000, bins: 800 }]);
    expect(peakRanges(sound, { start: 0, end: 48000 }, 800)).toEqual([]);
  });
});
