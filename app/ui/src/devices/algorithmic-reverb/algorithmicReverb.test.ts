import { describe, expect, it } from "vitest";
import effectParams from "../../../../../tests/fixtures/effect-params.json";
import effectPresets from "../../../../../tests/fixtures/effect-presets.json";
import { ALGORITHMIC_REVERB_PARAMS, REVERB_INIT, isReverbInit, readAlgorithmicReverbBank } from "./algorithmicReverbParams";
import { reverbAlgorithm, reverbTail } from "./algorithmicReverbTail";

const init = effectParams.algorithmic_reverb.map(({ default: value }) => value);
const detail = (params: unknown = init, effectId = "algorithmic_reverb") => ({ effectId, params });
const bankWith = (patch: Record<number, number>) => init.map((value, index) => patch[index] ?? value);

describe("Algorithmic Reverb bank", () => {
  it("uses the checked native slots and the audible Init bank", () => {
    expect(ALGORITHMIC_REVERB_PARAMS.map(({ id, min, max, default: value, stepped }) => ({
      id, min, max, default: value, stepped,
    }))).toEqual(effectParams.algorithmic_reverb);
    expect(REVERB_INIT).toEqual(init.map(Math.fround));
    expect(REVERB_INIT[10]).toBe(0.25);
    expect(isReverbInit(init)).toBe(true);
    expect(isReverbInit(REVERB_INIT)).toBe(true);
    expect(isReverbInit(bankWith({ 10: 1 }))).toBe(false);
  });

  it("preserves factory values, blends and decimal and binary f32 endpoints", () => {
    for (const [name, bank] of Object.entries(effectPresets.algorithmic_reverb)) {
      expect(readAlgorithmicReverbBank(detail(bank)), name).toBe(bank);
      expect(isReverbInit(bank)).toBe(false);
    }
    for (const convert of [Number, Math.fround]) {
      const bank = bankWith({ 0: 3.25, 1: 1.5, 3: convert(0.1), 12: convert(0.05) });
      expect(readAlgorithmicReverbBank(detail(bank))).toBe(bank);
    }
  });

  it("rejects foreign, incomplete, sparse, nonfinite and out-of-range banks", () => {
    const sparse = [...init];
    delete sparse[12];
    expect(readAlgorithmicReverbBank(detail(init, "reverb"))).toBeNull();
    for (const bank of [null, {}, sparse, init.slice(1), [...init, 0],
      bankWith({ 0: 4.1 }), bankWith({ 3: 0.099 }), bankWith({ 8: Infinity }),
      bankWith({ 10: NaN }), bankWith({ 12: 0.049 }), ["1", ...init.slice(1)]]) {
      expect(readAlgorithmicReverbBank(detail(bank))).toBeNull();
    }
  });
});

describe("Algorithmic Reverb timing estimate", () => {
  it("keeps a blended algorithm between its two neighbouring choices", () => {
    const blend = reverbAlgorithm(3.25);
    expect(blend.values).toEqual([0, 1, 2, 3, null, 4]);
    expect(blend.options[blend.selected]).toBe("Blend");
    expect(blend.description).toBe("Chamber 75% · Nonlinear 25%");
    expect(reverbAlgorithm(4).options[4]).toBe("Nonlinear");
    expect(reverbAlgorithm(0.0001).description).toBe("Room >99% · Hall <1%");
  });

  it("uses predelay and nominal RT60 for a feedback algorithm", () => {
    const tail = reverbTail(bankWith({ 2: 125, 3: 4, 12: 1 }));
    expect(tail).toMatchObject({ predelay: 0.125, end: 4.125, feedback: { seconds: 4, weight: 1 }, cloud: null });
    expect(tail.feedback?.points[0]).toEqual({ time: 0.125, level: 1 });
    expect(tail.feedback?.points.at(-1)).toEqual({ time: 4.125, level: 0.001 });
  });

  it("uses the finite rising reflections independently of feedback decay", () => {
    const tail = reverbTail(bankWith({ 0: 4, 2: 25, 3: 20, 12: 0.5 }));
    expect(tail).toMatchObject({ predelay: 0.025, end: 0.525, feedback: null, cloud: { seconds: 0.5, weight: 1 } });
    const taps = tail.cloud?.points ?? [];
    expect(taps).toHaveLength(24);
    expect(taps[0].time).toBeCloseTo(0.045);
    expect(taps.at(-1)?.time).toBeCloseTo(0.505);
    expect(taps[15].level).toBeGreaterThan(taps[1].level);
    expect(taps[15].level).toBeGreaterThan(taps[23].level);
  });

  it("represents both components of a Chamber/Nonlinear blend on the same timeline", () => {
    expect(reverbTail(bankWith({ 0: 3.25, 2: 50, 3: 0.5, 12: 0.8 }))).toMatchObject({
      predelay: 0.05, end: 0.8500000000000001,
      feedback: { seconds: 0.5, weight: 0.75 },
      cloud: { seconds: 0.8, weight: 0.25 },
    });
    expect(reverbTail(bankWith({ 0: 1.25 })).feedback?.weight).toBe(1);
  });
});
