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
