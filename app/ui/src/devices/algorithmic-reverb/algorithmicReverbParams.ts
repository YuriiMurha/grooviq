import type { ParamRange } from "../controls/paramDrag";

export const ALGORITHMIC_REVERB_EFFECT_ID = "algorithmic_reverb";

type ReverbParam = Readonly<ParamRange & {
  id: string;
  label: string;
  does: string;
} & (
  | { kind: "algorithm" }
  | { kind: "knob"; shortLabel?: string; unit: "%" | "ms" | "s" | "Hz" | "dB" | "colour" }
)>;

// Keep PARAM_IDS and SPEC in native order. Factory banks come from checked insert detail.
export const ALGORITHMIC_REVERB_PARAMS = [
  { id: "algorithm", label: "Algorithm", kind: "algorithm", min: 0, max: 4, default: 0, curve: "lin", stepped: false, does: "Selects the character of the reflections." },
  { id: "colour", label: "Colour", kind: "knob", unit: "colour", min: 0, max: 2, default: 0, curve: "lin", stepped: false, does: "Blends from bright to dark by damping high frequencies in the feedback." },
  { id: "predelay", label: "Predelay", shortLabel: "Pre-dly", kind: "knob", unit: "ms", min: 0, max: 250, default: 15, curve: "lin", stepped: false, does: "Delays the reverb after the dry signal." },
  { id: "decay", label: "Decay", kind: "knob", unit: "s", min: 0.1, max: 20, default: 2, curve: "log", stepped: false, does: "Sets the nominal decay time for the feedback algorithms." },
  { id: "size", label: "Size", kind: "knob", unit: "%", min: 0, max: 1, default: 0.5, curve: "lin", stepped: false, does: "Spaces the early reflections and delays the wet signal." },
  { id: "diffusion", label: "Diffusion", shortLabel: "Diffuse", kind: "knob", unit: "%", min: 0, max: 1, default: 0.7, curve: "lin", stepped: false, does: "Blends in two early reflections to spread the onset." },
  { id: "modulation", label: "Modulation", shortLabel: "Mod", kind: "knob", unit: "%", min: 0, max: 1, default: 0.25, curve: "lin", stepped: false, does: "Sets how far the wet delay moves." },
  { id: "low_cut", label: "Low cut", kind: "knob", unit: "Hz", min: 20, max: 1000, default: 80, curve: "log", stepped: false, does: "Removes low frequencies from the reverb." },
  { id: "high_cut", label: "High cut", kind: "knob", unit: "Hz", min: 1000, max: 20000, default: 16000, curve: "log", stepped: false, does: "Removes high frequencies from the reverb." },
  { id: "width", label: "Width", kind: "knob", unit: "%", min: 0, max: 2, default: 1, curve: "lin", stepped: false, does: "Sets the stereo spread of the reverb." },
  { id: "mix", label: "Mix", kind: "knob", unit: "%", min: 0, max: 1, default: 0.25, curve: "lin", stepped: false, does: "Blends the reverb with the dry signal." },
  { id: "output", label: "Output", kind: "knob", unit: "dB", min: -24, max: 12, default: 0, curve: "lin", stepped: false, does: "Trims the level after the wet and dry signals are mixed." },
  { id: "nonlinear_duration", label: "Nonlinear time", shortLabel: "Cloud", kind: "knob", unit: "s", min: 0.05, max: 1, default: 0.3, curve: "log", stepped: false, does: "Sets the length of the Nonlinear reflection cloud." },
] as const satisfies readonly ReverbParam[];

export const REVERB_INIT: readonly number[] = ALGORITHMIC_REVERB_PARAMS.map(({ default: value }) => Math.fround(value));

export function readAlgorithmicReverbBank(
  detail: Readonly<{ effectId: string; params: unknown }> | null | undefined,
): readonly number[] | null {
  if (detail?.effectId !== ALGORITHMIC_REVERB_EFFECT_ID) return null;
  const { params } = detail;
  if (!Array.isArray(params) || params.length !== ALGORITHMIC_REVERB_PARAMS.length) return null;
  const valid = ALGORITHMIC_REVERB_PARAMS.every(({ min, max }, index) => {
    const value: unknown = params[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    // The Rust command validates in f32. Preserve the checked values when editing other slots.
    const native = Math.fround(value);
    return native >= Math.fround(min) && native <= Math.fround(max);
  });
  return valid ? params : null;
}

export function isReverbInit(bank: readonly number[]) {
  return bank.length === REVERB_INIT.length && REVERB_INIT.every((value, index) => Math.fround(bank[index]) === value);
}
