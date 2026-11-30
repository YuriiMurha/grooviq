import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { FATTENER_RANGES, fattenerBank, tiltDecibels } from "./fattenerModel";

// Fourier magnitude of the DSP recurrence's linear impulse, with the nonlinear stages omitted.
function impulseResponse(frequency: number, sampleRate: number, amount: number, colour: number) {
  const tangent = Math.tan(Math.PI * 700 / sampleRate);
  const gain = tangent / (1 + tangent);
  let state = 0;
  let real = 0;
  let imaginary = 0;
  for (let sample = 0; sample < 2048; sample++) {
    const input = Number(sample === 0);
    const change = (input - state) * gain;
    const low = change + state;
    state = low + change;
    const response = input + amount * colour * (input / 2 - low);
    const phase = 2 * Math.PI * frequency * sample / sampleRate;
    real += response * Math.cos(phase);
    imaginary -= response * Math.sin(phase);
  }
  return 20 * Math.log10(Math.hypot(real, imaginary));
}

describe("Fattener tilt preview", () => {
  it.each([20, 700, 20000])("stays neutral at %i Hz when either macro is neutral", (frequency) => {
    expect(tiltDecibels(frequency, 48000, [0, 1])).toBe(0);
    expect(tiltDecibels(frequency, 48000, [1, 0])).toBe(0);
  });

  it.each([
    [20, 48000, 0.6, -0.6],
    [700, 96000, 0.7, 0.65],
    [10100, 22050, 0.5, 1],
    [20000, 192000, 1, -1],
  ])("matches the DSP linear impulse at %i Hz and %i samples/s", (frequency, rate, amount, colour) => {
    expect(tiltDecibels(frequency, rate, [amount, colour]))
      .toBeCloseTo(impulseResponse(frequency, rate, amount, colour), 8);
  });

  it("shelves opposite endpoints for bright and dark Colour", () => {
    expect(tiltDecibels(0, 48000, [1, 1])).toBeCloseTo(-6.0206, 4);
    expect(tiltDecibels(24000, 48000, [1, 1])).toBeCloseTo(3.5218, 4);
    expect(tiltDecibels(0, 48000, [1, -1])).toBeCloseTo(3.5218, 4);
    expect(tiltDecibels(24000, 48000, [1, -1])).toBeCloseTo(-6.0206, 4);
  });
});

describe("Fattener parameter bank", () => {
  it("matches the Rust-pinned insert IDs, ranges, defaults and step modes", () => {
    const contract = JSON.parse(readFileSync(new URL("../../../../../tests/fixtures/effect-params.json", import.meta.url), "utf8"));
    expect(FATTENER_RANGES.map(({ id, min, max, default: initial, stepped }) => (
      { id, min, max, default: initial, stepped }
    ))).toEqual(contract.fattener);
  });

  it("shows neutral defaults for an empty bank", () => {
    expect(fattenerBank([])).toEqual([0, 0]);
  });

  it("keeps valid values in DSP order and constrains invalid values", () => {
    expect(fattenerBank([0.6, -0.3])).toEqual([0.6, -0.3]);
    expect(fattenerBank([2, -2])).toEqual([1, -1]);
    expect(fattenerBank([0.6, NaN])).toEqual([0.6, 0]);
  });
});
