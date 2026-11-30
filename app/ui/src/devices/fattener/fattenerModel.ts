import { quantize, type ParamRange } from "../controls/paramDrag";

export type FattenerBank = readonly [amount: number, colour: number];
type FattenerParam = ParamRange & { id: string };

// Index order and neutral values match dsp/src/fattener.rs.
export const FATTENER_RANGES = [
  { id: "amount", min: 0, max: 1, default: 0, curve: "lin", stepped: false },
  { id: "colour", min: -1, max: 1, default: 0, curve: "lin", stepped: false },
] as const satisfies readonly [FattenerParam, FattenerParam];

export const TILT_HZ = 700;

export function fattenerBank(params: readonly number[]): FattenerBank {
  return [quantize(FATTENER_RANGES[0], params[0]), quantize(FATTENER_RANGES[1], params[1])];
}

export function tiltSampleRate(sampleRate: number | undefined): number {
  return sampleRate !== undefined && Number.isFinite(sampleRate)
    ? Math.min(192000, Math.max(22050, sampleRate))
    : 48000;
}

export function tiltDecibels(frequency: number, sampleRate: number, [amount, colour]: FattenerBank): number {
  // The TPT low-pass has response 1/(1 + j·ratio), prewarped at 700 Hz.
  const ratio = Math.tan(Math.PI * frequency / sampleRate) / Math.tan(Math.PI * TILT_HZ / sampleRate);
  const lowReal = 1 / (1 + ratio * ratio);
  // Mix the linear Colour stage with dry before taking magnitude. Dynamics and drive are omitted.
  const depth = amount * colour;
  return 20 * Math.log10(Math.hypot(1 + depth * (0.5 - lowReal), depth * ratio * lowReal));
}
