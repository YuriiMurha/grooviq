import { describe, expect, it } from "vitest";
import {
  BAND_PARAMETERS,
  MULTIBAND_PARAMS,
  checkedMultibandBank,
  crossoverMagnitudes,
  estimatedSplits,
  multibandSampleRate,
  transferLevel,
} from "./multibandModel";

const init = [0.5, 0.5, 1, 1, 0, 0, 0, 120, 2500, 0, 0, 1, 1, 1, 1, 1, 1] as const;

describe("Multiband Compressor parameter bank", () => {
  it("preserves the factory bank and the DSP index order", () => {
    expect(checkedMultibandBank(init)).toBe(init);
    expect(MULTIBAND_PARAMS.map(({ id, range }) => [id, range.min, range.max, range.default])).toEqual([
      ["depth", 0, 1, 0.5], ["time", 0, 1, 0.5], ["upward", 0, 1, 1], ["downward", 0, 1, 1],
      ["low_gain", -12, 12, 0], ["mid_gain", -12, 12, 0], ["high_gain", -12, 12, 0],
      ["low_mid_split", 40, 1000, 120], ["mid_high_split", 1000, 12000, 2500],
      ["output_gain", -24, 12, 0], ["input_gain", -24, 12, 0],
      ["low_upward", 0, 1, 1], ["mid_upward", 0, 1, 1], ["high_upward", 0, 1, 1],
      ["low_downward", 0, 1, 1], ["mid_downward", 0, 1, 1], ["high_downward", 0, 1, 1],
    ]);
    expect(BAND_PARAMETERS).toEqual([[11, 14, 4], [12, 15, 5], [13, 16, 6]]);
  });

  it("rejects incomplete, trailing, sparse, nonfinite and out-of-range values", () => {
    const missing = Array.from(init) as number[];
    delete missing[2];
    for (const bank of [init.slice(0, 16), [...init, 0], missing]) {
      expect(checkedMultibandBank(bank)).toBeNull();
    }
    for (const bad of [NaN, Infinity, -Infinity, -0.01, 1.01]) {
      expect(checkedMultibandBank([bad, ...init.slice(1)])).toBeNull();
    }
    expect(checkedMultibandBank(init.map((value, index) => index === 8 ? 12_001 : value))).toBeNull();
  });
});

describe("Multiband Compressor schematics", () => {
  it("uses both rate and split spacing while retaining requested bank values", () => {
    expect(multibandSampleRate(undefined)).toBe(48_000);
    expect(multibandSampleRate(NaN)).toBe(48_000);
    expect(multibandSampleRate(1000)).toBe(8000);
    expect(estimatedSplits(1000, 1000, 48_000)).toEqual([1000, 1500]);
    expect(estimatedSplits(1000, 12_000, 8000)).toEqual([1000, 3600]);
    expect(estimatedSplits(120, 12_000, 48_000)).toEqual([120, 12_000]);
  });

  it("plots the cascaded LR4 branch magnitudes and sums to unity at unity trims", () => {
    const splits = [120, 2500] as const;
    const lowCorner = crossoverMagnitudes(120, splits, 48_000);
    const upperCorner = crossoverMagnitudes(2500, splits, 48_000);
    expect(lowCorner[0]).toBeCloseTo(0.5, 10);
    expect(upperCorner[1]).toBeCloseTo(upperCorner[2], 10);
    expect(crossoverMagnitudes(20, splits, 48_000)[0]).toBeGreaterThan(0.999);
    expect(crossoverMagnitudes(20_000, splits, 48_000)[2]).toBeGreaterThan(0.999);
    for (const responses of [lowCorner, upperCorner]) {
      expect(responses.reduce((sum, level) => sum + level, 0)).toBeCloseTo(1, 10);
    }
  });

  it("shows the soft knee, capped lift and low-floor fade before trims", () => {
    expect(transferLevel(-95, 0, init)).toBe(-95);
    expect(transferLevel(-70, 0, init)).toBeGreaterThan(-70);
    const [, ...initialTail] = init;
    expect(transferLevel(-33.8, 0, [1, ...initialTail])).toBeCloseTo(-34.5387556222, 9);
    expect(transferLevel(-80, 0, [1, ...initialTail])).toBeCloseTo(-68, 10);
    expect(transferLevel(-10, 1, [0, ...initialTail])).toBe(-10);
    expect(transferLevel(-10, 1, init)).toBeLessThan(-10);
    expect(transferLevel(-10, 1, init)).not.toBe(transferLevel(-10, 2, init));
  });

  it("combines global and band strength in dB, then applies Depth in amplitude", () => {
    const [, ...initialTail] = init;
    const level = -60;
    const target = transferLevel(level, 0, [1, ...initialTail]) - level;
    expect(transferLevel(level, 0, init)).toBeCloseTo(level + 20 * Math.log10((1 + 10 ** (target / 20)) / 2), 10);
    const bank = checkedMultibandBank(init.map((value, index) => index === 0 ? 1 : index === 2 || index === 11 ? 0.5 : value));
    expect(bank).not.toBeNull();
    if (bank) expect(transferLevel(level, 0, bank)).toBeCloseTo(level + target / 4, 10);
  });
});
