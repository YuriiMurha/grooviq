import { roundHalfAway, type ParamRange } from "../controls/paramDrag";

const range = (min: number, max: number, initial: number): ParamRange =>
  ({ min, max, default: initial, curve: "lin", stepped: false });

export const BITCRUSHER_PARAMS = [
  { id: "bits", range: range(2, 24, 12), label: "Bit depth", unit: "bits", hint: "Sets the size of the amplitude steps." },
  { id: "period", range: range(1, 128, 4), label: "Sample hold", unit: "samples", hint: "Sets the nominal time between holds in host samples." },
  { id: "filter", range: range(0, 1, 1), label: "Filters", unit: "%", hint: "Blends the linked low-pass filters before and after the hold." },
  { id: "jitter", range: range(0, 0.45, 0), label: "Jitter", unit: "%", hint: "Varies each hold by a fraction of its nominal period." },
  { id: "dither", range: range(0, 1, 0), label: "Dither", unit: "LSB", hint: "Adds triangular noise during quantization." },
  { id: "mix", range: range(0, 1, 1), label: "Mix", unit: "%", hint: "Blends the processed output with the dry input." },
] as const;

type BankValues<Table> = { readonly [Index in keyof Table]: number };
export type BitcrusherBank = BankValues<typeof BITCRUSHER_PARAMS>;
export const BITCRUSHER_INIT = BITCRUSHER_PARAMS.map(({ range }) => range.default);

function isBitcrusherBank(params: readonly number[]): params is BitcrusherBank {
  return params.length === BITCRUSHER_PARAMS.length && BITCRUSHER_PARAMS.every(({ range }, index) => {
    const value = params[index];
    return Number.isFinite(value) && value >= range.min && value <= range.max;
  });
}

export function checkedBitcrusherBank(params: readonly number[]): BitcrusherBank | null {
  return isBitcrusherBank(params) ? params : null;
}

export function previewBitcrusherBank(bank: BitcrusherBank, draft: { index: number; value: number } | null): BitcrusherBank {
  if (!draft) return bank;
  const next = [...bank];
  next[draft.index] = draft.value;
  return checkedBitcrusherBank(next) ?? bank;
}

export function bitcrusherSampleRate(sampleRate: number): number {
  return Number.isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 384000 ? sampleRate : 48000;
}

export const effectiveHoldRate = (sampleRate: number, period: number) => sampleRate / period;

export function demoInput(sampleRate: number, period: number): number[] {
  const count = Math.max(Math.round(sampleRate * 0.004), Math.ceil(period * 12));
  return Array.from({ length: count + 1 }, (_, index) => {
    const phase = 2 * Math.PI * index / sampleRate;
    return 0.63 * Math.sin(500 * phase) + 0.18 * Math.sin(1250 * phase);
  });
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function lowPassPair(gain: number) {
  let first = 0;
  let second = 0;
  return (input: number) => {
    const firstDelta = (input - first) * gain;
    const low = first + firstDelta;
    first = low + firstDelta;
    const secondDelta = (low - second) * gain;
    const output = second + secondDelta;
    second = output + secondDelta;
    return output;
  };
}

function demoNoise(seed: number) {
  let state = seed;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

/** One generated channel at steady settings. The insert has its own seeds and smoothing history. */
export function modelCrusher(input: readonly number[], [bits, period, filter, jitter, dither, mix]: BitcrusherBank, active: boolean) {
  if (!active) return input.map(dry => ({ dry, held: dry, output: dry }));
  const scale = 2 ** (bits - 1);
  const tangent = Math.tan(Math.PI * 0.4 / period);
  const before = lowPassPair(tangent / (1 + tangent));
  const after = lowPassPair(tangent / (1 + tangent));
  const jitterNoise = demoNoise(0xce3e683d);
  const ditherNoise = demoNoise(0x1291aefb);
  let held = 0;
  let remaining = 0;
  return input.map(dry => {
    const pre = before(dry);
    const signal = dry + filter * (pre - dry);
    if (remaining <= 0) {
      const noise = ditherNoise() - ditherNoise();
      const code = roundHalfAway(clamp(signal, -1, 1) * scale + (signal === 0 ? 0 : dither * noise));
      held = clamp(code, -scale, scale - 1) / scale;
      remaining += Math.max(1, period * (1 + jitter * (2 * jitterNoise() - 1)));
    }
    remaining--;
    const wet = held + filter * (after(held) - held);
    return { dry, held, output: dry + mix * (wet - dry) };
  });
}
