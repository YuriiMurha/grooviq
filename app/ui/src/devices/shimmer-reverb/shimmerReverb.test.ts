import { describe, expect, it } from "vitest";
import effectParams from "../../../../../tests/fixtures/effect-params.json";
import effectPresets from "../../../../../tests/fixtures/effect-presets.json";
import { SHIMMER_REVERB_PARAMS, SHIMMER_INIT, isShimmerInit, readShimmerReverbBank } from "./shimmerReverbParams";
import { nominalShimmerAmplitude, pitchMode, shimmerTail, SHIMMER_CIRCULATION_SECONDS } from "./shimmerReverbModel";

const init = effectPresets.shimmer_reverb.Init;
const detail = (params: unknown, effectId = "shimmer_reverb") => ({ effectId, params });
const bankWith = (patch: Record<number, number>) => init.map((value, index) => patch[index] ?? value);

describe("Shimmer Reverb bank", () => {
  it("uses the native slot order, ranges and audible Init", () => {
    expect(SHIMMER_REVERB_PARAMS.map(({ id, min, max, default: value, stepped }) => ({
      id, min, max, default: value, stepped,
    }))).toEqual(effectParams.shimmer_reverb);
    expect(SHIMMER_INIT).toEqual(init.map(Math.fround));
    expect(SHIMMER_INIT[0]).toBe(Math.fround(0.15));
    expect(isShimmerInit(init)).toBe(true);
    expect(isShimmerInit(SHIMMER_INIT)).toBe(true);
    expect(isShimmerInit(bankWith({ 0: 0.5 }))).toBe(false);
  });

  it("retains the original factory banks and accepts both representations of f32 endpoints", () => {
    for (const [name, bank] of Object.entries(effectPresets.shimmer_reverb)) {
      expect(readShimmerReverbBank(detail(bank)), name).toBe(bank);
      expect(isShimmerInit(bank), name).toBe(name === "Init");
    }
    for (const convert of [Number, Math.fround]) {
      const bank = bankWith({ 1: convert(0.2), 2: 2.25, 3: convert(0.98) });
      expect(readShimmerReverbBank(detail(bank))).toBe(bank);
    }
  });

  it("rejects foreign, incomplete, sparse, nonfinite and out-of-range banks", () => {
    const sparse = [...init];
    delete sparse[2];
    expect(readShimmerReverbBank(detail(init, "reverb"))).toBeNull();
    for (const bank of [null, {}, sparse, init.slice(1), [...init, 0],
      bankWith({ 1: 0.199 }), bankWith({ 2: 3.01 }), bankWith({ 3: 0.981 }),
      bankWith({ 4: Infinity }), bankWith({ 5: NaN }), ["0", ...init.slice(1)]]) {
      expect(readShimmerReverbBank(detail(bank))).toBeNull();
    }
  });
});

describe("Shimmer Reverb model", () => {
  it("summarizes the native pitch routes in order with complementary adjacent shares", () => {
    expect([0, 1, 2, 3].map(pitch => pitchMode(pitch).summary)).toEqual([
      ["Octave up"],
      ["Fifth up"],
      ["Octave down"],
      ["Fifth down"],
    ]);
    const blended = pitchMode(2.25);
    expect(blended.options).toEqual(["Octave up", "Fifth up", "Octave down", "Blend", "Fifth down"]);
    expect(blended.values).toEqual([0, 1, 2, null, 3]);
    expect(blended.values[blended.selected]).toBeNull();
    expect(blended.summary).toEqual(["Octave down 75%", "Fifth down 25%"]);
    expect(pitchMode(1.5).summary).toEqual(["Fifth up 50%", "Octave down 50%"]);
    expect(pitchMode(2.125).summary).toEqual(["Octave down 87.5%", "Fifth down 12.5%"]);
    // The native f32 lands below the rounding tie.
    expect(pitchMode(0.0025).summary).toEqual(["Octave up 99.8%", "Fifth up 0.2%"]);
    expect(pitchMode(0.0001).summary).toEqual(["Octave up >99.9%", "Fifth up <0.1%"]);
    expect(pitchMode(0.9999).summary).toEqual(["Octave up <0.1%", "Fifth up >99.9%"]);
  });

  it("models native loop gain at 120 ms and fractional nominal times", () => {
    expect(SHIMMER_CIRCULATION_SECONDS).toBe(0.12);
    const tail = shimmerTail(bankWith({ 1: 4.25, 2: 1.25, 3: 0.8 }), true);
    expect(tail).toEqual({ state: "wet", gain: 0.8 * Math.exp(-6.9077554 * 0.12 / 4.25) });
    if (tail.state !== "wet") throw new Error("Expected an active wet tail");
    expect(nominalShimmerAmplitude(tail.gain, 0)).toBe(1);
    expect(nominalShimmerAmplitude(tail.gain, 0.06)).toBeCloseTo(Math.sqrt(tail.gain), 12);
    expect(nominalShimmerAmplitude(tail.gain, 0.12)).toBeCloseTo(tail.gain, 12);
    expect(nominalShimmerAmplitude(tail.gain, 0.24)).toBeCloseTo(tail.gain ** 2, 12);
  });

  it("distinguishes no recirculation from zero wet output and bypass", () => {
    expect(shimmerTail(bankWith({ 3: 0 }), true)).toEqual({ state: "wet", gain: 0 });
    expect(nominalShimmerAmplitude(0, 0.119)).toBe(1);
    expect(nominalShimmerAmplitude(0, 0.12)).toBe(0);
    expect(shimmerTail(bankWith({ 0: 0 }), true)).toEqual({ state: "dry" });
    expect(shimmerTail(init, false)).toEqual({ state: "bypassed" });
  });
});
