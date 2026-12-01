import { describe, expect, it } from "vitest";
import params from "../../../../../tests/fixtures/effect-params.json";
import presets from "../../../../../tests/fixtures/effect-presets.json";
import {
  LOFI_INIT, LOFI_PARAMS, checkedLofiBank, describeNoiseBed, lofiPeakDb, modelMotion, noiseBedBlend, previewLofiBank,
} from "./lofiColourModel";

describe("Lo-fi Colour bank", () => {
  it("uses the ordered continuous native ranges and a dry Tape Init", () => {
    expect(LOFI_PARAMS.map(({ id, range: { min, max, default: initial, stepped } }) =>
      ({ id, min, max, default: initial, stepped }))).toEqual(params.lofi_colour);
    expect(LOFI_INIT).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(LOFI_INIT).toEqual(params.lofi_colour.map(param => param.default));
    expect(Object.keys(presets.lofi_colour)).toEqual(["Paper Haze", "Bent Ribbon", "Small Hours"]);
    for (const bank of Object.values(presets.lofi_colour)) expect(checkedLofiBank(bank)).toBe(bank);
  });

  it("checks the entire bank before using a draft and preserves fractional beds on unrelated edits", () => {
    const stored = [0.4, 0.6, 0.2, 0.1, 0.25, 0.75, 0.125, 1.3125];
    const valid = checkedLofiBank(stored);
    expect(valid).toBe(stored);
    if (!valid) throw new Error("Expected a complete native bank");
    expect(previewLofiBank(valid, { index: 0, value: 1 })).toEqual([1, 0.6, 0.2, 0.1, 0.25, 0.75, 0.125, 1.3125]);
    expect(checkedLofiBank(stored.slice(1))).toBeNull();
    expect(checkedLofiBank([...stored, 0])).toBeNull();
    expect(checkedLofiBank([Infinity, ...stored.slice(1)])).toBeNull();
    expect(checkedLofiBank([...stored.slice(0, -1), 2.01])).toBeNull();
  });

  it("interpolates only adjacent noise beds", () => {
    expect(noiseBedBlend(0.25)).toEqual({ lower: 0, upper: 1, mix: 0.25 });
    expect(noiseBedBlend(1.75)).toEqual({ lower: 1, upper: 2, mix: 0.75 });
    expect(describeNoiseBed(1.75)).toBe("Tape 25%, Hum 75%");
    expect(describeNoiseBed(1.001)).toBe("Tape >99%, Hum <1%");
    expect(describeNoiseBed(1)).toBe("Tape");
    expect(describeNoiseBed(2)).toBe("Hum");
  });
});

describe("Modeled motion and noise bed", () => {
  it("scales all three lanes by Magnitude and shows dips near wow crests", () => {
    const crest = 0.25 / 0.7;
    const bank = [1, 1, 1, 0, 0, 0, 1, 2] as const;
    expect(modelMotion(crest, bank).dip).toBeCloseTo(1);
    expect(modelMotion(0.75 / 0.7, bank).dip).toBe(0);
    const full = modelMotion(crest, bank);
    const half = modelMotion(crest, previewLofiBank(bank, { index: 0, value: 0.5 }));
    expect(half.wow).toBeCloseTo(full.wow / 2);
    expect(half.dip).toBeCloseTo(full.dip / 2);
    expect(half.bed).toBeCloseTo(full.bed / 2);
    expect(modelMotion(crest, [0, 0, 0, 0, 0, 0, 0, 1])).toEqual({ wow: 0, dip: 0, bed: 0 });
  });

  it("models different beds and keeps their blends linear", () => {
    const point = 0.005;
    const bank = [1, 1, 0, 0, 0, 0, 0, 1] as const;
    const tape = modelMotion(point, bank).bed;
    const hum = modelMotion(point, previewLofiBank(bank, { index: 7, value: 2 })).bed;
    expect(hum).toBeCloseTo(1);
    expect(tape).not.toBe(hum);
    expect(modelMotion(point, previewLofiBank(bank, { index: 7, value: 1.25 })).bed).toBeCloseTo(tape * 0.75 + hum * 0.25);
  });

  it("shows a dry response on bypass even with the colour modules turned up", () => {
    const bank = [0.9, 0.5, 0.75, 0.5, 0.25, 0.125, 0.7, 1.3125] as const;
    const crest = 0.25 / 0.7;
    expect(modelMotion(crest, bank).dip).toBeGreaterThan(0.5);
    expect(modelMotion(crest, bank, false)).toEqual({ wow: 0, dip: 0, bed: 0 });
  });

  it("uses the mixer's −60 to 0 dBFS peak range", () => {
    expect(lofiPeakDb(10 ** (-30 / 20))).toBeCloseTo(-30);
    expect(lofiPeakDb(0.5)).toBeCloseTo(-6.02, 2);
    expect(lofiPeakDb(0)).toBe(-60);
    expect(lofiPeakDb(0.0001)).toBe(-60);
    expect(lofiPeakDb(1.25)).toBe(0);
  });
});
