import { describe, expect, it } from "vitest";
import effectParams from "../../../../../tests/fixtures/effect-params.json";
import effectPresets from "../../../../../tests/fixtures/effect-presets.json";
import { saturationPeak, saturationPreview, saturationTransfer } from "./saturationModel";
import { formatSaturationValue, isSaturationInit, readSaturationBank, SATURATION_INIT, SATURATION_MODELS, SATURATION_PARAMS } from "./saturationParams";

const presets = effectPresets.saturation;
const init = presets.Init;
const detail = (params: unknown, effectId = "saturation") => ({ effectId, params });
const bankWith = (patch: Record<number, number>) => init.map((value, index) => patch[index] ?? value);

describe("Saturation live peaks", () => {
  it("maps the louder channel of either row to the same dBFS scale", () => {
    expect(saturationPeak([0.001, 0.1])).toEqual({ db: -20, fill: 2 / 3, text: "-20.0" });
    expect(saturationPeak([1, 0.1])).toEqual({ db: 0, fill: 1, text: "0.0" });
    expect(saturationPeak([0.001, 2])).toEqual({ db: 0, fill: 1, text: "6.0" });
  });

  it("distinguishes silence from positive peaks below the display range", () => {
    expect(saturationPeak([0, 0])).toEqual({ db: -60, fill: 0, text: "−∞" });
    expect(saturationPeak([0.0001, 0])).toEqual({ db: -60, fill: 0, text: "≤−60" });
  });
});

describe("Saturation bank", () => {
  it("uses the ordered native slots, ranges, modes and Init", () => {
    expect(SATURATION_PARAMS.map(({ id, min, max, default: value, stepped }) => ({
      id, min, max, default: value, stepped,
    }))).toEqual(effectParams.saturation);
    expect(SATURATION_MODELS).toEqual(["Tube", "Tape", "Transistor", "Console"]);
    expect(SATURATION_INIT).toEqual(init);
    expect(isSaturationInit(init)).toBe(true);
    expect(isSaturationInit(init.slice(1))).toBe(false);
    expect(isSaturationInit(bankWith({ 6: 0.999 }))).toBe(false);
  });

  it("accepts every native preset and retains valid fractional values", () => {
    expect(Object.keys(presets)).toEqual(["Init", "Amber filament", "Soft spool", "Edge current", "Desk glow"]);
    for (const [name, params] of Object.entries(presets)) {
      expect(readSaturationBank(detail(params)), name).toBe(params);
      expect(isSaturationInit(params), name).toBe(name === "Init");
    }
    const fractional = [1.49, 5.125, -0.1625, 2.75, 43.125, 15752.75, 0.375, 0.6325, -0.625];
    expect(readSaturationBank(detail(fractional))).toBe(fractional);
  });

  it("rejects foreign, incomplete, sparse, nonfinite and out-of-range banks", () => {
    const sparse = [...init];
    delete sparse[1];
    expect(readSaturationBank(detail(init, "distortion"))).toBeNull();
    for (const params of [null, {}, sparse, init.slice(1), [...init, 0], ["0", ...init.slice(1)],
      bankWith({ 0: 3.01 }), bankWith({ 1: Infinity }), bankWith({ 6: -0.001 }),
      bankWith({ 5: 999 }), bankWith({ 7: NaN }), bankWith({ 8: 12.01 })]) {
      expect(readSaturationBank(detail(params))).toBeNull();
    }
  });

  it("chooses the frequency unit after rounding to the displayed Hz precision", () => {
    expect(formatSaturationValue(999.94, "Hz")).toBe("999.9 Hz");
    expect(formatSaturationValue(999.96, "Hz")).toBe("1 kHz");
    expect(formatSaturationValue(15752.75, "Hz")).toBe("15.75 kHz");
  });
});

describe("Saturation transfer", () => {
  it.each([
    [0, 0.6304951451, -0.5128447871],
    [1, 0.5862240298, -0.5862240298],
    [2, 0.3939393939, -0.3939393939],
    [3, 0.6285971771, -0.5992011470],
  ])("matches the nominal model %i on both sides of zero", (model, positive, negative) => {
    const transfer = saturationTransfer(bankWith({ 0: model }), true);
    expect(transfer(0)).toBe(0);
    expect(transfer(0.65)).toBeCloseTo(positive, 7);
    expect(transfer(-0.65)).toBeCloseTo(negative, 7);
  });

  it("rounds the stored model as Rust does and bounds the rational curve at high drive", () => {
    const input = 0.65;
    expect(saturationTransfer(bankWith({ 0: 1.49 }), true)(input)).toBeCloseTo(0.5862240298, 7);
    expect(saturationTransfer(bankWith({ 0: 1.5 }), true)(input)).toBeCloseTo(0.3939393939, 7);
    const tube = saturationTransfer(bankWith({ 1: 30, 3: 18, 6: 0 }), true);
    expect(tube(0.2)).toBeCloseTo(1.1799991536, 7);
    expect(tube(1)).toBe(tube(0.2));
  });

  it("combines Drive and Boost in dB, compensates the wet signal, then applies Mix and Output", () => {
    const input = 0.25;
    const driveAndBoost = 4;
    const driven = input * 10 ** (driveAndBoost / 20);
    const wet = driven / (1 + driven) * 10 ** (-driveAndBoost * 0.375 / 20);
    const mixed = (input * 0.3 + wet * 0.7) * 10 ** (4 / 20);
    const shape = bankWith({ 0: 2, 1: 1.25, 3: 2.75, 6: 0.375, 7: 0.7, 8: 4 });
    expect(saturationTransfer(shape, true)(input)).toBeCloseTo(mixed, 12);
    expect(saturationTransfer(bankWith({ 8: 6, 7: 0 }), true)(input)).toBeCloseTo(input * 10 ** (6 / 20), 12);
  });

  it("shows unity on bypass and leaves tone and filter controls outside the static shape", () => {
    const bank = presets["Edge current"];
    const bypass = saturationTransfer(bank, false);
    const filtered = saturationTransfer(bankWith({ 2: -1, 4: 560, 5: 2400 }), true);
    const nominal = saturationTransfer(init, true);
    for (const input of [-1, -0.4, 0, 0.4, 1]) {
      expect(bypass(input)).toBe(input);
      expect(filtered(input)).toBe(nominal(input));
    }
  });

  it("fits each factory preset and keeps a hot bank's scale on bypass", () => {
    for (const [name, bank] of Object.entries(presets)) {
      expect(saturationPreview(bank, true).limit, name).toBe(1);
    }
    const hot = bankWith({ 0: 3, 1: 30, 3: 18, 6: 0, 7: 1, 8: 12 });
    const preview = saturationPreview(hot, true);
    expect(preview.limit).toBe(7);
    expect(preview.points.at(-1)).toEqual([1, saturationTransfer(hot, true)(1)]);
    expect(saturationPreview(hot, false)).toEqual({ limit: 7, points: [[-1, -1], [1, 1]] });
  });

  it.each([0, 1, 2, 3])("contains the sampled curve for model %i at gain extremes", model => {
    const preGain = [[0, 0], [0, 18], [30, 0], [30, 18]];
    const blending = [[0, 0], [0, 0.5], [0, 1], [1, 0], [1, 0.5], [1, 1]];
    for (const [drive, boost] of preGain) {
      for (const [autoGain, mix] of blending) {
        for (const output of [-24, 12]) {
          const bank = bankWith({ 0: model, 1: drive, 3: boost, 6: autoGain, 7: mix, 8: output });
          const { limit, points } = saturationPreview(bank, true);
          expect(points.every(([, value]) => Math.abs(value) <= limit), `bank ${bank.join(", ")}`).toBe(true);
        }
      }
    }
  });
});
