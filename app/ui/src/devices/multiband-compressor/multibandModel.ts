import type { ParamRange } from "../controls/paramDrag";

const amount = (initial: number): ParamRange => ({ min: 0, max: 1, default: initial, curve: "lin", stepped: false });
const gain = (min: number): ParamRange => ({ min, max: 12, default: 0, curve: "lin", stepped: false });
const split = (min: number, max: number, initial: number): ParamRange =>
  ({ min, max, default: initial, curve: "log", stepped: false });

type Parameter = Readonly<{ id: string; label: string; range: ParamRange; unit: "%" | "Hz" | "dB"; hint: string }>;

const bandGain = { label: "Gain", range: gain(-12), unit: "dB", hint: "Trims the band after dynamics." } as const;
const bandUp = { label: "Up", range: amount(1), unit: "%", hint: "Scales the global upward amount in this band." } as const;
const bandDown = { label: "Down", range: amount(1), unit: "%", hint: "Scales the global downward amount in this band." } as const;

// Keep DSP bank order, including Output before Input. Splits are requested Hz.
export const MULTIBAND_PARAMS = [
  { id: "depth", label: "Depth", range: amount(0.5), unit: "%", hint: "Scales the dynamic gain change in all bands." },
  { id: "time", label: "Time", range: amount(0.5), unit: "%", hint: "Scales attack and release together. Higher is slower." },
  { id: "upward", label: "Upward", range: amount(1), unit: "%", hint: "Scales the lift applied to quiet detail in all bands." },
  { id: "downward", label: "Downward", range: amount(1), unit: "%", hint: "Scales the reduction applied to peaks in all bands." },
  { id: "low_gain", ...bandGain },
  { id: "mid_gain", ...bandGain },
  { id: "high_gain", ...bandGain },
  { id: "low_mid_split", label: "Low / Mid", range: split(40, 1000, 120), unit: "Hz", hint: "Sets the requested Low / Mid crossover." },
  { id: "mid_high_split", label: "Mid / High", range: split(1000, 12000, 2500), unit: "Hz", hint: "Sets the requested Mid / High crossover." },
  { id: "output_gain", label: "Output", range: gain(-24), unit: "dB", hint: "Trims the recombined signal." },
  { id: "input_gain", label: "Input", range: gain(-24), unit: "dB", hint: "Trims the signal before the crossovers and detectors." },
  { id: "low_upward", ...bandUp },
  { id: "mid_upward", ...bandUp },
  { id: "high_upward", ...bandUp },
  { id: "low_downward", ...bandDown },
  { id: "mid_downward", ...bandDown },
  { id: "high_downward", ...bandDown },
] as const satisfies readonly Parameter[];

type ParameterTable = typeof MULTIBAND_PARAMS;
type BankValues<Table> = { readonly [Index in keyof Table]: number };
export type MultibandBank = BankValues<ParameterTable>;
export type MultibandIndex = Exclude<keyof ParameterTable, keyof readonly unknown[]> extends infer Index
  ? Index extends `${infer NumberIndex extends number}` ? NumberIndex : never
  : never;
export type MultibandBand = 0 | 1 | 2;

export const BAND_NAMES = ["Low", "Mid", "High"] as const;

export const BAND_PARAMETERS = [
  [11, 14, 4],
  [12, 15, 5],
  [13, 16, 6],
] as const satisfies readonly (readonly MultibandIndex[])[];

/** A malformed or stale-length bank cannot be displayed as, or edited into, a valid bank. */
function isMultibandBank(params: readonly number[]): params is MultibandBank {
  return params.length === MULTIBAND_PARAMS.length && MULTIBAND_PARAMS.every(({ range }, index) => {
    const value = params[index];
    return Number.isFinite(value) && value >= range.min && value <= range.max;
  });
}

export function checkedMultibandBank(params: readonly number[]): MultibandBank | null {
  return isMultibandBank(params) ? params : null;
}

export function multibandSampleRate(sampleRate?: number): number {
  return sampleRate !== undefined && Number.isFinite(sampleRate)
    ? Math.min(384_000, Math.max(8000, sampleRate)) : 48_000;
}

export function estimatedSplits(low: number, high: number, rate: number): readonly [number, number] {
  const limit = 0.45 * rate;
  const cappedLow = Math.min(low, limit);
  return [cappedLow, Math.max(Math.min(high, limit), 1.5 * cappedLow)];
}

export function crossoverMagnitudes(
  frequency: number, [lowSplit, highSplit]: readonly [number, number], rate: number,
): readonly [number, number, number] {
  const warp = (hz: number) => Math.tan(Math.PI * hz / rate);
  const warpedFrequency = warp(frequency);
  const low = 1 / (1 + (warpedFrequency / warp(lowSplit)) ** 4);
  const upperLowPass = 1 / (1 + (warpedFrequency / warp(highSplit)) ** 4);
  // The Low allpass aligns phase without changing magnitude. Mid and High share the first high-pass.
  return [low, (1 - low) * upperLowPass, (1 - low) * (1 - upperLowPass)];
}

const UP_THRESHOLDS = [-40.8, -41.8, -40.8] as const;
const DOWN_THRESHOLDS = [-33.8, -30.2, -35.5] as const;

function kneeCurve(distance: number, slope: number): number {
  if (distance < -3) return 0;
  if (distance <= 3) return slope * (distance + 3) ** 2 / 12;
  return slope * distance;
}

/** Static band target before trims. Detector history and Time belong to the running detector. */
export function transferLevel(level: number, band: MultibandBand, bank: MultibandBank): number {
  const [up, down] = BAND_PARAMETERS[band];
  const floorFade = Math.min(1, Math.max(0, (level + 90) / 20));
  const lift = Math.min(24, kneeCurve(UP_THRESHOLDS[band] - level, 1 - 1 / 4.17)) * floorFade;
  const reduction = kneeCurve(level - DOWN_THRESHOLDS[band], 1 / 66.7 - 1);
  const target = lift * bank[2] * bank[up] + reduction * bank[3] * bank[down];
  return level + 20 * Math.log10(1 + bank[0] * (10 ** (target / 20) - 1));
}
