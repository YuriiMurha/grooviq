import type { ParamRange } from "../controls/paramDrag";

const amount = { min: 0, max: 1, default: 0, curve: "lin", stepped: false } as const;
const bed = { min: 0, max: 2, default: 1, curve: "lin", stepped: false } as const;

export const LOFI_PARAMS = [
  { id: "magnitude", range: amount, label: "Magnitude", hint: "Blends the whole colour chain with the dry signal." },
  { id: "noise", range: amount, label: "Noise", hint: "Sets how much noise follows the input level." },
  { id: "wow_flutter", range: amount, label: "Wow / Flutter", hint: "Blends in varying delay for pitch movement." },
  { id: "distortion", range: amount, label: "Drive", hint: "Increases saturation drive and blends it in." },
  { id: "digital", range: amount, label: "Digital", hint: "Blends in stepped amplitude and sample holds." },
  { id: "space", range: amount, label: "Space", hint: "Adds a short stereo echo." },
  { id: "dropouts", range: amount, label: "Dropouts", hint: "Deepens level dips near the peaks of slow wow." },
  { id: "noise_selection", range: bed, label: "Noise type", hint: "Selects a noise bed. Stored values can blend adjacent beds." },
] as const satisfies readonly { id: string; range: ParamRange; label: string; hint: string }[];

export const NOISE_BEDS = ["Vinyl", "Tape", "Hum"] as const;
export const NOISE_INDEX = 7;
export const PLOT_SECONDS = 2;

type BankValues<Table> = { readonly [Index in keyof Table]: number };
export type LofiBank = BankValues<typeof LOFI_PARAMS>;
export const LOFI_INIT = LOFI_PARAMS.map(({ range }) => range.default);

function isLofiBank(params: readonly number[]): params is LofiBank {
  return params.length === LOFI_PARAMS.length && LOFI_PARAMS.every(({ range }, index) => {
    const value = params[index];
    return Number.isFinite(value) && value >= range.min && value <= range.max;
  });
}

export function checkedLofiBank(params: readonly number[]): LofiBank | null {
  return isLofiBank(params) ? params : null;
}

export function previewLofiBank(bank: LofiBank, draft: { index: number; value: number } | null): LofiBank {
  if (!draft) return bank;
  const next = [...bank];
  next[draft.index] = draft.value;
  return checkedLofiBank(next) ?? bank;
}

export function noiseBedBlend(selection: number) {
  const lower = Math.floor(selection);
  const upper = Math.ceil(selection);
  return { lower, upper, mix: selection - lower };
}

export function describeNoiseBed(selection: number) {
  const { lower, upper, mix } = noiseBedBlend(selection);
  if (lower === upper) return NOISE_BEDS[lower];
  const upperPercent = Math.round(mix * 100);
  const percent = (value: number) => value === 0 ? "<1%" : value === 100 ? ">99%" : `${value}%`;
  return `${NOISE_BEDS[lower]} ${percent(100 - upperPercent)}, ${NOISE_BEDS[upper]} ${percent(upperPercent)}`;
}

const wave = (seconds: number, hz: number) => Math.sin(2 * Math.PI * hz * seconds);

export function modelMotion(seconds: number, [magnitude, noise, wobble, , , , dropouts, selection]: LofiBank) {
  if (magnitude === 0) return { wow: 0, dip: 0, bed: 0 };
  const slow = wave(seconds, 0.7);
  const wow = (slow + 0.15 * wave(seconds, 6.3)) * wobble * magnitude;
  const dip = Math.max(0, slow - 0.8) * 5 * dropouts * magnitude;
  // A repeatable texture sketch. Its noise is independent of the engine RNG and input envelope.
  const tick = Math.round(seconds * 160);
  const hash = Math.imul(tick + 1, 0x9e3779b9);
  const tape = ((hash ^ (hash >>> 16)) >>> 0) / 0x80000000 - 1;
  const vinyl = Math.abs(tape) > 0.99 ? Math.sign(tape) : tape * 0.15;
  const beds = [vinyl, tape, wave(seconds, 50)];
  const { lower, upper, mix } = noiseBedBlend(selection);
  const bed = (beds[lower] + (beds[upper] - beds[lower]) * mix) * noise * magnitude;
  return { wow, dip, bed };
}

export function plotPosition(frames: bigint, origin: bigint, sampleRate: number): number {
  const rate = Number.isSafeInteger(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
  const span = BigInt(rate) * BigInt(PLOT_SECONDS);
  return Number((frames - origin) % span) / Number(span);
}
