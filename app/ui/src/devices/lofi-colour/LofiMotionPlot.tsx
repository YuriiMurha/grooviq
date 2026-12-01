import { useId, useMemo, useRef } from "react";
import type { MixerInsertTarget } from "../../api/mixer";
import { useBoxSize } from "../controls/gesture";
import { describeNoiseBed, modelMotion, NOISE_INDEX, PLOT_SECONDS, type LofiBank } from "./lofiColourModel";
import { useLofiActivity, type LofiActivity } from "./useLofiActivity";

const LEFT = 33;
const DIP_Y = 70;
const SAMPLES = 320;
const plotX = (fraction: number, right: number) => LEFT + (right - LEFT) * fraction;

function motionTraces(bank: LofiBank, right: number) {
  const traces = { wow: [] as string[], dip: [] as string[], bed: [] as string[] };
  for (let index = 0; index <= SAMPLES; index++) {
    const fraction = index / SAMPLES;
    const value = modelMotion(PLOT_SECONDS * fraction, bank);
    const x = plotX(fraction, right).toFixed(2);
    traces.wow.push(`${x},${(38 - 13 * value.wow).toFixed(2)}`);
    traces.dip.push(`${x},${(DIP_Y + 16 * value.dip).toFixed(2)}`);
    traces.bed.push(`${x},${(103 - 12 * value.bed).toFixed(2)}`);
  }
  return { wow: traces.wow.join(" "), dip: traces.dip.join(" "), bed: traces.bed.join(" ") };
}

function MotionPlot({ bank, activity, stillLabel = "Live activity unavailable" }: {
  bank: LofiBank;
  activity?: LofiActivity;
  stillLabel?: string;
}) {
  const caption = useId();
  const box = useRef<HTMLElement>(null);
  const { w } = useBoxSize(box);
  const width = Math.max(100, w);
  const right = width - 9;
  const ticks = width < 210 ? [0, 1, 2] : [0, 0.5, 1, 1.5, 2];
  const traces = useMemo(() => motionTraces(bank, right), [bank, right]);
  const cursor = activity?.status === "active" ? activity.cursor : null;
  const status = activity?.status === "active" ? "Live signal"
    : activity?.status === "idle" ? "Live signal idle" : stillLabel;
  return (
    <figure className="lofi-plot" ref={box}>
      <svg viewBox={`0 0 ${width} 145`} role="img" aria-label="Modeled wow, flutter, level dips and noise bed" aria-describedby={caption}>
        <g className="lofi-plot-grid">
          {ticks.map(time => <line key={time} x1={plotX(time / PLOT_SECONDS, right)} x2={plotX(time / PLOT_SECONDS, right)} y1="12" y2="120" />)}
          {[38, DIP_Y, 103].map(y => <line key={y} x1={LEFT} x2={right} y1={y} y2={y} />)}
        </g>
        <text x="5" y="41">Wow</text>
        <text x="5" y="73">Dip</text>
        <text x="5" y="106">Bed</text>
        <polygon className="lofi-dip-fill" points={`${LEFT},${DIP_Y} ${traces.dip} ${right},${DIP_Y}`} />
        <polyline className="lofi-wow" points={traces.wow} />
        <polyline className="lofi-dip" points={traces.dip} />
        <polyline className="lofi-bed" points={traces.bed} />
        {cursor !== null && <line className="lofi-cursor" x1={plotX(cursor, right)} x2={plotX(cursor, right)} y1="12" y2="120" />}
        {ticks.map(time => <text key={time} x={plotX(time / PLOT_SECONDS, right)} y="136"
          textAnchor={time === PLOT_SECONDS ? "end" : "middle"}>{time} s</text>)}
      </svg>
      <figcaption id={caption}>
        <div className="lofi-plot-legend">
          <span className="lofi-wow">Wow / Flutter</span>
          <span className="lofi-dip">Level dips</span>
          <span className="lofi-bed">Noise bed</span>
        </div>
        <div className="lofi-plot-summary">
          <span>{describeNoiseBed(bank[NOISE_INDEX])} · {Math.round(bank[0] * 100)}% Magnitude</span>
          <span className="lofi-activity" role="status">{status}</span>
        </div>
        <span>Modeled traces. Live activity uses measured insert peaks.</span>
      </figcaption>
    </figure>
  );
}

function LiveMotionPlot({ bank, target, sampleRate }: { bank: LofiBank; target: MixerInsertTarget; sampleRate: number }) {
  const activity = useLofiActivity(target, sampleRate);
  return <MotionPlot bank={bank} activity={activity} />;
}

export function LofiMotionPlot({ bank, target, sampleRate, active }: {
  bank: LofiBank;
  target: MixerInsertTarget | null;
  sampleRate: number;
  active: boolean;
}) {
  if (!target) return <MotionPlot bank={bank} stillLabel={active ? "Live activity unavailable" : "Insert bypassed"} />;
  const { generation, revision, track, insert } = target;
  return <LiveMotionPlot key={`${generation}:${revision}:${track}:${insert}:${sampleRate}`}
    bank={bank} target={target} sampleRate={sampleRate} />;
}
