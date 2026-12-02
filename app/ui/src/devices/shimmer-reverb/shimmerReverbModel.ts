const PITCH_ROUTES = ["Octave up", "Fifth up", "Octave down", "Fifth down"];
export const SHIMMER_CIRCULATION_SECONDS = 0.12;

function formatWeight(tenths: number) {
  if (tenths === 0) return "<0.1%";
  if (tenths === 1000) return ">99.9%";
  return `${tenths / 10}%`;
}

export function pitchMode(value: number) {
  const native = Math.fround(value);
  const lower = Math.floor(native);
  const blend = native - lower;
  const options = [...PITCH_ROUTES];
  const values: (number | null)[] = PITCH_ROUTES.map((_, index) => index);
  if (blend === 0) {
    const label = PITCH_ROUTES[lower];
    return { options, values, selected: lower, routes: [{ label, weight: 1 }], summary: [label] };
  }

  // A stored blend sits between its real choices in the keyboard order.
  const selected = lower + 1;
  options.splice(selected, 0, "Blend");
  values.splice(selected, 0, null);
  const routes = [
    { label: PITCH_ROUTES[lower], weight: 1 - blend },
    { label: PITCH_ROUTES[lower + 1], weight: blend },
  ];
  const upperTenths = Math.round(blend * 1000);
  const summary = [
    `${routes[0].label} ${formatWeight(1000 - upperTenths)}`,
    `${routes[1].label} ${formatWeight(upperTenths)}`,
  ];
  return { options, values, selected, routes, summary };
}

type ShimmerTail = { state: "wet"; gain: number } | { state: "dry" } | { state: "bypassed" };

export function shimmerTail(bank: readonly number[], active: boolean): ShimmerTail {
  const [mix, decay, , feedback] = bank;
  if (!active) return { state: "bypassed" };
  if (mix === 0) return { state: "dry" };
  // Match the native feedback coefficient, without modelling pitch reads or diffusion.
  return { state: "wet", gain: feedback * Math.exp(-6.9077554 * SHIMMER_CIRCULATION_SECONDS / decay) };
}

export function nominalShimmerAmplitude(gain: number, seconds: number) {
  if (gain === 0) return seconds < SHIMMER_CIRCULATION_SECONDS ? 1 : 0;
  return gain ** (seconds / SHIMMER_CIRCULATION_SECONDS);
}
