const ALGORITHMS = ["Room", "Hall", "Plate", "Chamber", "Nonlinear"];
const LAST_ALGORITHM = ALGORITHMS.length - 1;
const COLOUR_NAMES = ["Bright", "Warm", "Dark"];

function percent(share: number) {
  const rounded = Math.round(share * 100);
  if (rounded === 0) return "<1%";
  if (rounded === 100) return ">99%";
  return `${rounded}%`;
}

export function reverbColourLabel(value: number) {
  const native = Math.fround(value);
  const lower = Math.floor(native);
  if (native === lower) return COLOUR_NAMES[lower];
  return `${COLOUR_NAMES[lower]}–${COLOUR_NAMES[lower + 1]} ${percent(native - lower)}`;
}

export function reverbAlgorithm(value: number) {
  const current = Math.fround(value);
  const lower = Math.floor(current);
  const blend = current - lower;
  const options = [...ALGORITHMS];
  const values: (number | null)[] = ALGORITHMS.map((_, index) => index);
  if (blend === 0) return { options, values, selected: lower, description: null };

  // A saved blend is a readback state between the two real choices. Arrows move to either neighbour.
  const selected = lower + 1;
  options.splice(selected, 0, "Blend");
  values.splice(selected, 0, null);
  const description = `${ALGORITHMS[lower]} ${percent(1 - blend)} · ${ALGORITHMS[selected]} ${percent(blend)}`;
  return { options, values, selected, description };
}

type TailPoint = Readonly<{ time: number; level: number }>;

export function reverbTail(bank: readonly number[]) {
  const algorithm = Math.fround(bank[0]);
  const predelay = bank[2] / 1000;
  const wetOffset = predelay + bank[4] * 0.08 + bank[6] * 0.002;
  const decay = bank[3];
  const duration = bank[12];
  const cloudWeight = Math.max(0, algorithm - (LAST_ALGORITHM - 1));
  const feedbackWeight = 1 - cloudWeight;

  // Use the wet read head's midpoint. The network and diffusion timings are omitted.
  // Both components share one time axis in a saved blend.
  const feedback = feedbackWeight > 0 ? {
    seconds: decay,
    weight: feedbackWeight,
    points: Array.from({ length: 41 }, (_, index): TailPoint => {
      const fraction = index / 40;
      return { time: wetOffset + fraction * decay, level: feedbackWeight * 10 ** (-3 * fraction) };
    }),
  } : null;
  const cloud = cloudWeight > 0 ? {
    seconds: duration,
    weight: cloudWeight,
    points: Array.from({ length: 24 }, (_, index): TailPoint => {
      const fraction = (index + 1) / 25;
      // Normalise the schematic envelope to its peak at 2/3 of the duration.
      return { time: wetOffset + fraction * duration, level: cloudWeight * 6.75 * fraction ** 2 * (1 - fraction) };
    }),
  } : null;
  const end = wetOffset + Math.max(feedback?.seconds ?? 0, cloud?.seconds ?? 0);
  return { predelay, wetOffset, end, feedback, cloud };
}
