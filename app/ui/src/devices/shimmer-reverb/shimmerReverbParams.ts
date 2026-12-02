import type { ParamRange } from "../controls/paramDrag";

export const SHIMMER_REVERB_EFFECT_ID = "shimmer_reverb";

type ShimmerParam = Readonly<ParamRange & {
  id: string;
  label: string;
  does: string;
  unit?: "%" | "s";
}>;

// Native PARAM_IDS and SPEC order. Factory banks come from checked insert detail.
export const SHIMMER_REVERB_PARAMS = [
  { id: "mix", label: "Mix", min: 0, max: 1, default: 0.15, curve: "lin", stepped: false, unit: "%", does: "Blends the reverb with the dry signal." },
  { id: "decay", label: "Decay", min: 0.2, max: 20, default: 4, curve: "log", stepped: false, unit: "s", does: "Sets how much the reverb decays per circulation." },
  { id: "pitch", label: "Pitch", min: 0, max: 3, default: 0, curve: "lin", stepped: false, does: "Chooses the pitch shift used in the reverb loop." },
  { id: "feedback", label: "Feedback", min: 0, max: 0.98, default: 0.65, curve: "lin", stepped: false, unit: "%", does: "Sets how much of the reverb is sent around the loop again." },
  { id: "diffusion", label: "Diffusion", min: 0, max: 1, default: 0.7, curve: "lin", stepped: false, unit: "%", does: "Spreads the recirculating reflections across the delay lines." },
  { id: "modulation", label: "Modulation", min: 0, max: 1, default: 0.2, curve: "lin", stepped: false, unit: "%", does: "Sets how much the pitched reads move." },
] as const satisfies readonly ShimmerParam[];

export const SHIMMER_INIT: readonly number[] = SHIMMER_REVERB_PARAMS.map(({ default: value }) => Math.fround(value));

export function readShimmerReverbBank(
  detail: Readonly<{ effectId: string; params: unknown }> | null | undefined,
): readonly number[] | null {
  if (detail?.effectId !== SHIMMER_REVERB_EFFECT_ID) return null;
  const { params } = detail;
  if (!Array.isArray(params) || params.length !== SHIMMER_REVERB_PARAMS.length) return null;
  const valid = SHIMMER_REVERB_PARAMS.every(({ min, max }, index) => {
    const value: unknown = params[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    // The Rust command validates in f32. Preserve the checked values when editing other slots.
    const native = Math.fround(value);
    return native >= Math.fround(min) && native <= Math.fround(max);
  });
  return valid ? params : null;
}

export function isShimmerInit(bank: readonly number[]) {
  return bank.length === SHIMMER_INIT.length && SHIMMER_INIT.every((value, index) => Math.fround(bank[index]) === value);
}
