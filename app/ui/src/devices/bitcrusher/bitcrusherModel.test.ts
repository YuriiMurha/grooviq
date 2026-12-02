import { describe, expect, it } from "vitest";
import params from "../../../../../tests/fixtures/effect-params.json";
import presets from "../../../../../tests/fixtures/effect-presets.json";
import {
  BITCRUSHER_INIT, BITCRUSHER_PARAMS, checkedBitcrusherBank, demoInput, effectiveHoldRate, modelCrusher, previewBitcrusherBank,
} from "./bitcrusherModel";

describe("Bitcrusher bank", () => {
  it("uses the ordered native continuous values and shipped factory settings", () => {
    expect(BITCRUSHER_PARAMS.map(({ id, range: { min, max, default: initial, stepped } }) =>
      ({ id, min, max, default: initial, stepped }))).toEqual(params.bitcrusher);
    expect(BITCRUSHER_INIT).toEqual([12, 4, 1, 0, 0, 1]);
    expect(BITCRUSHER_INIT).toEqual(params.bitcrusher.map(param => param.default));
    expect(presets.bitcrusher).toEqual({
      "Clean Steps": [6, 4, 0, 0, 0, 1],
      "Filtered Dust": [8, 8, 1, 0, 0.5, 1],
      "Loose Grain": [4, 12, 0.5, 0.4, 1, 0.8],
    });
    for (const bank of Object.values(presets.bitcrusher)) expect(checkedBitcrusherBank(bank)).toBe(bank);
  });

  it("validates the whole bank and keeps fractional bits and period on unrelated edits", () => {
    const stored = [9.375, 4.625, 0.5, 0.125, 0.25, 0.625];
    const valid = checkedBitcrusherBank(stored);
    expect(valid).toBe(stored);
    if (!valid) throw new Error("Expected a complete bank");
    expect(previewBitcrusherBank(valid, { index: 5, value: 1 })).toEqual([9.375, 4.625, 0.5, 0.125, 0.25, 1]);
    for (const bank of [stored.slice(1), [...stored, 0], [Infinity, ...stored.slice(1)],
      [12, 0, 1, 0, 0, 1], [12, 4, 1, 0.46, 0, 1]]) {
      expect(checkedBitcrusherBank(bank)).toBeNull();
    }
  });
});

describe("Bitcrusher schematic", () => {
  it("uses the actual sample rate for nominal hold Hz and the generated source time", () => {
    expect(effectiveHoldRate(44100, 4)).toBe(11025);
    expect(effectiveHoldRate(96000, 4.5)).toBeCloseTo(21333.3333);
    const lowRate = demoInput(24000, 4);
    const highRate = demoInput(48000, 4);
    expect(lowRate).toHaveLength(97);
    expect(lowRate).toEqual(highRate.filter((_, index) => index % 2 === 0));
    expect(demoInput(24000, 128).slice(0, lowRate.length)).toEqual(lowRate);
  });

  it("shows fractional bit spacing and carries fractional hold overshoot", () => {
    const source = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
    const modeled = modelCrusher(source, [4.5, 2.5, 0, 0, 0, 1], true);
    expect(modeled.map(({ held }, index) => index === 0 || held !== modeled[index - 1].held ? index : -1)
      .filter(index => index >= 0)).toEqual([0, 3, 5, 8]);
    expect(modeled[3].held).toBeCloseTo(5 / 2 ** 3.5);
    expect(modeled[3].held).not.toBe(modelCrusher(source, [4, 2.5, 0, 0, 0, 1], true)[3].held);
  });

  it("keeps all traces on the same samples and blends or bypasses without altering the input", () => {
    const source = [-0.75, -0.5, 0.25, 0.8];
    const bank = [2, 2, 0, 0, 0, 0.25] as const;
    const modeled = modelCrusher(source, bank, true);
    expect(modeled.map(sample => sample.dry)).toEqual(source);
    expect(modeled.map(sample => sample.held)).toEqual([-1, -1, 0.5, 0.5]);
    expect(modeled.map(sample => sample.output)).toEqual([-0.8125, -0.625, 0.3125, expect.closeTo(0.725, 9)]);
    expect(modelCrusher(source, bank, false).map(sample => sample.output)).toEqual(source);
    expect(modelCrusher(source, [2, 2, 0, 0, 0, 0], true).map(sample => sample.output)).toEqual(source);
  });

  it("matches the linked pre- and post-filter impulse response", () => {
    const tangent = Math.tan(0.4 * Math.PI);
    const gain = tangent / (1 + tangent);
    const [first, second] = modelCrusher([1, 0, 0, 0], [24, 1, 1, 0, 0, 1], true);
    expect(first.held).toBeCloseTo(gain ** 2, 6);
    expect(second.held).toBeCloseTo(4 * gain ** 2 * (1 - gain), 6);
    expect(first.output).toBeCloseTo(gain ** 2 * first.held, 6);
  });

  it("lowers the linked filter cutoff when the hold period increases", () => {
    const tangent = Math.tan(0.1 * Math.PI);
    const gain = tangent / (1 + tangent);
    const tail = 2 * gain * (1 - gain);
    const decay = 1 - 2 * gain;
    const modeled = modelCrusher([1, 0, 0, 0, 0], [24, 4, 1, 0, 0, 1], true);
    expect(modeled[0].held).toBeCloseTo(gain ** 2, 6);
    expect(modeled[0].output).toBeCloseTo(gain ** 4, 6);
    expect(modeled[3].held).toBe(modeled[0].held);
    // At sample four the hold reads the fourth lag of the two-pole impulse.
    expect(modeled[4].held).toBeCloseTo(2 * gain * tail * decay ** 3 + 3 * tail ** 2 * decay ** 2, 6);
  });

  it("jitters holds deterministically within both sides of the nominal period", () => {
    const ramp = Array.from({ length: 256 }, (_, index) => (index + 1) / 512);
    const bank = [24, 12, 0, 0.4, 0, 1] as const;
    const jittered = modelCrusher(ramp, bank, true);
    let start = 0;
    const lengths: number[] = [];
    for (let index = 1; index < jittered.length; index++) {
      if (jittered[index].held !== jittered[start].held) {
        lengths.push(index - start);
        start = index;
      }
    }
    // The fractional 7.2–16.8-sample bounds straddle integer read positions.
    const shortest = Math.min(...lengths);
    const longest = Math.max(...lengths);
    expect(shortest).toBeGreaterThanOrEqual(7);
    expect(longest).toBeLessThanOrEqual(17);
    // This fixed seed reaches both ends closely enough to catch reduced jitter depth.
    expect(shortest).toBeLessThanOrEqual(8);
    expect(longest).toBeGreaterThanOrEqual(16);
    expect(modelCrusher(ramp, bank, true)).toEqual(jittered);
  });

  it("clamps jittered periods to at least one sample before carrying the remainder", () => {
    const ramp = Array.from({ length: 8 }, (_, index) => (index + 1) / 32);
    expect(modelCrusher(ramp, [24, 1, 0, 0.45, 0, 1], true).map(({ held }) => held * 32))
      .toEqual([1, 2, 3, 3, 5, 6, 7, 8]);
  });

  it("scales the triangular dither and gates it on exact silence", () => {
    const source = Array(4).fill(0.075);
    const full = modelCrusher(source, [3, 1, 0, 0, 1, 1], true);
    const half = modelCrusher(source, [3, 1, 0, 0, 0.5, 1], true);
    expect(full.map(({ held }) => held)).toEqual([0.25, 0, 0, 0.25]);
    expect(half.map(({ held }) => held)).toEqual([0, 0, 0, 0.25]);
    const silence = modelCrusher(Array(64).fill(0), [2, 1, 0, 0, 1, 1], true);
    expect(silence.every(({ held }) => held === 0)).toBe(true);
  });

  it("limits the positive endpoint to the highest available code", () => {
    expect(modelCrusher([1, -1], [2, 1, 0, 0, 0, 1], true).map(({ held }) => held)).toEqual([0.5, -1]);
  });
});
