import { nominalShimmerAmplitude, SHIMMER_CIRCULATION_SECONDS, shimmerTail } from "./shimmerReverbModel";

const PREVIEW_SECONDS = 4;
const WIDTH = 240;
const HEIGHT = 45;
const BASELINE = HEIGHT - 1;
const ZERO_FEEDBACK_X = WIDTH * SHIMMER_CIRCULATION_SECONDS / PREVIEW_SECONDS;

function plotTail(gain: number) {
  if (gain === 0) return `0,1 ${ZERO_FEEDBACK_X},1 ${ZERO_FEEDBACK_X},${BASELINE} ${WIDTH},${BASELINE}`;
  return Array.from({ length: 65 }, (_, index) => {
    const fraction = index / 64;
    const amplitude = nominalShimmerAmplitude(gain, PREVIEW_SECONDS * fraction);
    return `${WIDTH * fraction},${BASELINE - amplitude * (BASELINE - 1)}`;
  }).join(" ");
}

export function ShimmerReverbDisplay({ bank, active, pitchSummary, pitchSummaryId }: {
  bank: readonly number[] | null;
  active: boolean;
  pitchSummary?: readonly string[];
  pitchSummaryId: string;
}) {
  const tail = bank && shimmerTail(bank, active);
  const note = !tail ? "Settings unavailable"
    : tail.state === "bypassed" ? "Insert bypassed"
    : tail.state === "dry" ? "Mix at 0%"
    : tail.gain === 0 ? "No recirculation"
    : null;

  return (
    <figure className="shimmer-reverb-tail" aria-label="Nominal tail">
      <figcaption>
        <strong>Nominal tail</strong>
        <span>{SHIMMER_CIRCULATION_SECONDS * 1000} ms reference loop</span>
      </figcaption>
      {pitchSummary && (
        <div className="shimmer-reverb-pitch-summary" id={pitchSummaryId}>
          {pitchSummary.map(route => <span key={route}>{route}</span>)}
        </div>
      )}
      <svg className="shimmer-reverb-plot" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
        <path className="shimmer-reverb-grid" d={`M0 ${BASELINE}H${WIDTH} M60 1V${BASELINE} M120 1V${BASELINE} M180 1V${BASELINE} M240 1V${BASELINE}`} />
        {tail?.state === "wet" && <polyline className="shimmer-reverb-curve" points={plotTail(tail.gain)} />}
      </svg>
      <div className="shimmer-reverb-axis" aria-hidden="true">
        <span>0 s</span><span>1</span><span>2</span><span>3</span><span>4 s</span>
      </div>
      <div className="shimmer-reverb-tail-note">{note ?? "Normalized level. Actual tail varies with pitch and diffusion."}</div>
    </figure>
  );
}
