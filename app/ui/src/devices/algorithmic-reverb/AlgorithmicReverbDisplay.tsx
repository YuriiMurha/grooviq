import { useId } from "react";
import { reverbTail } from "./algorithmicReverbTail";

const PLOT_LEFT = 2;
const PLOT_RIGHT = 298;
const BASELINE = 55;
const formatTime = (seconds: number) => seconds >= 1
  ? `${Number(seconds.toFixed(3))} s`
  : `${Number((seconds * 1000).toFixed(1))} ms`;

export function AlgorithmicReverbDisplay({ bank, active }: { bank: readonly number[] | null; active: boolean }) {
  const title = useId();
  const summary = useId();
  const tail = bank && reverbTail(bank);
  const position = (time: number) => PLOT_LEFT + time / (tail?.end ?? 1) * (PLOT_RIGHT - PLOT_LEFT);
  const height = (level: number) => BASELINE - 49 * Math.sqrt(level);

  const decayPoints = tail?.feedback?.points.map(({ time, level }) =>
    `${position(time).toFixed(2)},${height(level).toFixed(2)}`,
  ).join(" ");

  return (
    <figure className="algorithmic-reverb-tail" aria-labelledby={title} aria-describedby={summary}>
      <figcaption className="algorithmic-reverb-tail-heading">
        <strong id={title}>Estimated tail</strong>
        <span id={summary} className="algorithmic-reverb-tail-summary">
          {tail && active ? (
            <>
              <span>{formatTime(tail.predelay)} predelay</span>
              <span title="Predelay plus Size and the mid-cycle modulation delay">{formatTime(tail.wetOffset)} wet offset</span>
              {tail.feedback && <span title="Nominal time for feedback to drop by 60 dB">{formatTime(tail.feedback.seconds)} RT60</span>}
              {tail.cloud && <span>{formatTime(tail.cloud.seconds)} cloud</span>}
            </>
          ) : <span>{active ? "Settings unavailable" : "Bypassed"}</span>}
        </span>
      </figcaption>
      {tail && active && (
        <>
          <svg className="algorithmic-reverb-plot" viewBox="0 0 300 58" preserveAspectRatio="none" aria-hidden="true">
            <path className="algorithmic-reverb-grid" d="M2 16H298 M2 35H298 M2 55H298" />
            <line className="algorithmic-reverb-predelay" x1={position(tail.predelay)} x2={position(tail.predelay)} y1={2} y2={BASELINE} />
            {tail.feedback && <polyline className="algorithmic-reverb-decay" points={decayPoints} />}
            {tail.cloud?.points.map(({ time, level }) => (
              <line key={time} className="algorithmic-reverb-tap" x1={position(time)} x2={position(time)}
                y1={height(level)} y2={BASELINE} />
            ))}
          </svg>
          <div className="algorithmic-reverb-axis" aria-hidden="true"><span>0</span><span>{formatTime(tail.end)}</span></div>
        </>
      )}
    </figure>
  );
}
