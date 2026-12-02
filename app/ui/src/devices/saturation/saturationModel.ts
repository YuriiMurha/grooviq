// Nominal memoryless curves from dsp/src/saturation.rs and dsp/src/util.rs.
function fastTanh(value: number) {
  const x = Math.max(-4.97, Math.min(4.97, value));
  const squared = x * x;
  const numerator = x * (135135 + squared * (17325 + squared * (378 + squared)));
  const denominator = 135135 + squared * (62370 + squared * (3150 + 28 * squared));
  return numerator / denominator;
}

function shape(model: number, x: number) {
  switch (model) {
    case 0: {
      const t = fastTanh(x);
      return t + 0.18 * t * t;
    }
    case 1: {
      const t = fastTanh(x * 0.8);
      return t * 1.25 - 0.10 * t * t * t;
    }
    case 2:
      return x / (1 + Math.abs(x));
    default: {
      const t = fastTanh(x * 0.65);
      return (t + 0.06 * t * t) / 0.65;
    }
  }
}

const dbToGain = (db: number) => 10 ** (db / 20);
const previewInputs = Array.from({ length: 129 }, (_, index) => {
  const x = (index - 64) / 64;
  // Resolve the knee near zero even at the full 48 dB of input gain.
  return x * Math.abs(x);
});

/** Preview at settled control values. Tone, cuts, FIR oversampling and timing are signal-dependent. */
export function saturationTransfer(bank: readonly number[], active: boolean): (input: number) => number {
  if (!active) return input => input;
  const [storedModel, drive, , boost, , , autoGain, mix, output] = bank;
  const model = Math.round(Math.fround(storedModel));
  const inputDb = drive + boost;
  const inputGain = dbToGain(inputDb);
  const compensation = dbToGain(-inputDb * autoGain);
  const outputGain = dbToGain(output);
  return input => {
    const wet = shape(model, input * inputGain) * compensation;
    return (input + (wet - input) * mix) * outputGain;
  };
}

export function saturationPreview(bank: readonly number[], active: boolean) {
  const nominal = saturationTransfer(bank, true);
  // The models are monotonic. Keep their active range on bypass for comparison.
  const limit = Math.max(1, Math.ceil(Math.max(-nominal(-1), nominal(1))));
  const inputs = active ? previewInputs : [-1, 1];
  const transfer = active ? nominal : saturationTransfer(bank, false);
  return { limit, points: inputs.map(input => [input, transfer(input)] as const) };
}

export const SATURATION_PEAK_FLOOR_DBFS = -60;

/** Uses the louder channel of a checked stereo peak. The readout retains over-range values. */
export function saturationPeak([left, right]: readonly [number, number]) {
  const peak = Math.max(left, right);
  const actual = 20 * Math.log10(peak);
  const floor = SATURATION_PEAK_FLOOR_DBFS;
  const db = Math.max(floor, Math.min(0, actual));
  return {
    db,
    fill: (db - floor) / -floor,
    text: peak === 0 ? "−∞" : actual < floor ? "≤−60" : (Math.round(actual * 10) / 10).toFixed(1),
  };
}
