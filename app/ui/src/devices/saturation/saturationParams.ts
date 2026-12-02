import type { ParamRange } from "../controls/paramDrag";

export const SATURATION_EFFECT_ID = "saturation";
export const SATURATION_MODELS = ["Tube", "Tape", "Transistor", "Console"];

type SaturationParam = Readonly<ParamRange & {
  id: string;
  label: string;
  does: string;
  unit?: "dB" | "Hz" | "%";
}>;

// Native PARAM_IDS and SPEC order. Factory banks come from checked insert detail.
export const SATURATION_PARAMS = [
  { id: "model", label: "Model", min: 0, max: 3, default: 0, curve: "lin", stepped: true, does: "Chooses the saturation character." },
  { id: "drive", label: "Drive", min: 0, max: 30, default: 0, curve: "lin", stepped: false, unit: "dB", does: "Drives the saturator harder." },
  { id: "tone", label: "Tone", min: -1, max: 1, default: 0, curve: "lin", stepped: false, unit: "%", does: "Tilts the saturated signal toward lows or highs." },
  { id: "boost", label: "Boost", min: 0, max: 18, default: 0, curve: "lin", stepped: false, unit: "dB", does: "Adds gain before saturation." },
  { id: "low_cut", label: "Low Cut", min: 20, max: 2000, default: 20, curve: "log", stepped: false, unit: "Hz", does: "Filters lows from the saturated signal." },
  { id: "high_cut", label: "High Cut", min: 1000, max: 20000, default: 20000, curve: "log", stepped: false, unit: "Hz", does: "Filters highs from the saturated signal." },
  { id: "auto_gain", label: "Auto Gain", min: 0, max: 1, default: 1, curve: "lin", stepped: false, unit: "%", does: "Sets how much Drive and Boost gain is compensated on the saturated signal." },
  { id: "mix", label: "Mix", min: 0, max: 1, default: 1, curve: "lin", stepped: false, unit: "%", does: "Blends the saturated and dry signals." },
  { id: "output", label: "Output", min: -24, max: 12, default: 0, curve: "lin", stepped: false, unit: "dB", does: "Adjusts the level after mixing." },
] as const satisfies readonly SaturationParam[];

export const SATURATION_INIT: readonly number[] = SATURATION_PARAMS.map(({ default: value }) => value);

export function formatSaturationValue(value: number, unit: NonNullable<SaturationParam["unit"]>): string {
  const rounded = (amount: number) => Number(amount.toFixed(2));
  if (unit === "%") return `${rounded(value * 100)}%`;
  if (unit === "Hz") {
    const hz = Number(value.toFixed(1));
    return hz >= 1000 ? `${rounded(value / 1000)} kHz` : `${hz} Hz`;
  }
  return `${rounded(value)} ${unit}`;
}

export function readSaturationBank(detail: Readonly<{ effectId: string; params: unknown }>): readonly number[] | null {
  if (detail.effectId !== SATURATION_EFFECT_ID) return null;
  const { params } = detail;
  if (!Array.isArray(params) || params.length !== SATURATION_PARAMS.length) return null;
  const valid = SATURATION_PARAMS.every(({ min, max }, index) => {
    const value: unknown = params[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    const native = Math.fround(value);
    return native >= min && native <= max;
  });
  return valid ? params : null;
}

export function isSaturationInit(bank: readonly number[]) {
  return bank.length === SATURATION_INIT.length && SATURATION_INIT.every((value, index) => Math.fround(bank[index]) === value);
}
