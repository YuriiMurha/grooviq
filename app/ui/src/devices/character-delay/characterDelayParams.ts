import type { ParamRange } from "../controls/paramDrag";

export const CHARACTER_DELAY_EFFECT_ID = "character_delay";

export const CHARACTER_DELAY_DIVISIONS = [
  { label: "1/32", beats: 0.125 },
  { label: "1/16", beats: 0.25 },
  { label: "1/16 dotted", beats: 0.375 },
  { label: "1/8 triplet", beats: 1 / 3 },
  { label: "1/8", beats: 0.5 },
  { label: "1/8 dotted", beats: 0.75 },
  { label: "1/4 triplet", beats: 2 / 3 },
  { label: "1/4", beats: 1 },
  { label: "1/2", beats: 2 },
] as const;

type DelayParameter = Readonly<ParamRange & { id: string; label: string } & (
  | { kind: "choice"; options: readonly string[] }
  | { kind: "knob"; unit: "%" | "ms" | "Hz" | "dB" }
  | { kind: "host"; unit: "BPM" }
)>;

// Keep the native SPEC and PARAM_IDS order. The parent takes preset names and banks from insert
// detail and the native preset command. Slot 8 belongs to the host in the running insert.
export const CHARACTER_DELAY_PARAMS = [
  { id: "sync", label: "Timing", kind: "choice", options: ["Free", "Sync"], min: 0, max: 1, default: 1, curve: "lin", stepped: true },
  { id: "division", label: "Division", kind: "choice", options: CHARACTER_DELAY_DIVISIONS.map(({ label }) => label), min: 0, max: 8, default: 4, curve: "lin", stepped: true },
  { id: "time_ms", label: "Time", kind: "knob", unit: "ms", min: 1, max: 2000, default: 250, curve: "log", stepped: false },
  { id: "feedback", label: "Feedback", kind: "knob", unit: "%", min: 0, max: 0.95, default: 0.35, curve: "lin", stepped: false },
  { id: "ping_pong", label: "Ping-pong", kind: "choice", options: ["Off", "On"], min: 0, max: 1, default: 1, curve: "lin", stepped: true },
  { id: "low_cut", label: "Low cut", kind: "knob", unit: "Hz", min: 20, max: 2000, default: 200, curve: "log", stepped: false },
  { id: "high_cut", label: "High cut", kind: "knob", unit: "Hz", min: 1000, max: 20000, default: 7000, curve: "log", stepped: false },
  { id: "mix", label: "Mix", kind: "knob", unit: "%", min: 0, max: 1, default: 0.25, curve: "lin", stepped: false },
  { id: "bpm", label: "Host tempo", kind: "host", unit: "BPM", min: 20, max: 400, default: 140, curve: "lin", stepped: false },
  { id: "mode", label: "Mode", kind: "choice", options: ["Digital", "Tape", "Analogue"], min: 0, max: 2, default: 0, curve: "lin", stepped: false },
  { id: "character", label: "Character", kind: "knob", unit: "%", min: 0, max: 1, default: 0.35, curve: "lin", stepped: false },
  { id: "duck", label: "Duck", kind: "knob", unit: "%", min: 0, max: 1, default: 0, curve: "lin", stepped: false },
  { id: "modulation_depth", label: "Mod depth", kind: "knob", unit: "%", min: 0, max: 1, default: 0, curve: "lin", stepped: false },
  { id: "modulation_hz", label: "Mod rate", kind: "knob", unit: "Hz", min: 0.05, max: 5, default: 0.5, curve: "log", stepped: false },
  { id: "output", label: "Output", kind: "knob", unit: "dB", min: -24, max: 6, default: 0, curve: "lin", stepped: false },
] as const satisfies readonly DelayParameter[];

/** The parent supplies detail after its target and revision checks. Preserve the admitted values,
 * including fractional enum slots. The DSP interprets those when it consumes the bank. */
export function readCharacterDelayBank(
  detail: Readonly<{ effectId: string; params: unknown }> | null | undefined,
): readonly number[] | null {
  if (detail?.effectId !== CHARACTER_DELAY_EFFECT_ID) return null;
  const { params } = detail;
  if (!Array.isArray(params) || params.length !== CHARACTER_DELAY_PARAMS.length) return null;
  const valid = CHARACTER_DELAY_PARAMS.every(({ min, max }, i) => {
    const value: unknown = params[i];
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    // The mixer compares f32 values, including the fractional range endpoints in SPEC.
    const native = Math.fround(value);
    return native >= Math.fround(min) && native <= Math.fround(max);
  });
  return valid ? params : null;
}
