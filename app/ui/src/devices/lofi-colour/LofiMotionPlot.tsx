import { useId, useMemo, useRef, type CSSProperties } from "react";
import type { MixerInsertTarget } from "../../api/mixer";
import { useBoxSize } from "../controls/gesture";
import { describeNoiseBed, LOFI_METER_FLOOR_DB, lofiPeakDb, modelMotion, NOISE_INDEX, PLOT_SECONDS, type LofiBank } from "./lofiColourModel";
import { useLofiActivity, type LofiActivity } from "./useLofiActivity";

const LEFT = 33;
const DIP_Y = 70;
const SAMPLES = 320;
const plotX = (fraction: number, right: number) => LEFT + (right - LEFT) * fraction;

function motionTraces(bank: LofiBank, right: number, active: boolean) {
  const traces = { wow: [] as string[], dip: [] as string[], bed: [] as string[] };
  for (let index = 0; index <= SAMPLES; index++) {
    const fraction = index / SAMPLES;
    const value = modelMotion(PLOT_SECONDS * fraction, bank, active);
    const x = plotX(fraction, right).toFixed(2);
    traces.wow.push(`${x},${(38 - 13 * value.wow).toFixed(2)}`);
    traces.dip.push(`${x},${(DIP_Y + 16 * value.dip).toFixed(2)}`);
    traces.bed.push(`${x},${(103 - 12 * value.bed).toFixed(2)}`);
  }
  return { wow: traces.wow.join(" "), dip: traces.dip.join(" "), bed: traces.bed.join(" ") };
}

function MotionPlot({ bank, activity, active = true }: {
  bank: LofiBank;
  activity?: LofiActivity;
  active?: boolean;
}) {
  const caption = useId();
  const box = useRef<HTMLElement>(null);
  const { w } = useBoxSize(box);
  const width = Math.max(100, w);
  const right = width - 9;
  const ticks = width < 210 ? [0, 1, 2] : [0, 0.5, 1, 1.5, 2];
  const traces = useMemo(() => motionTraces(bank, right, active), [bank, right, active]);
  const peakDb = activity?.status === "active" && activity.peak !== null ? lofiPeakDb(activity.peak) : null;
  const status = !active ? "Insert bypassed" : activity?.status === "active" ? "Live signal"
    : activity?.status === "idle" ? "Live signal idle" : "Live activity unavailable";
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
          <div className="lofi-activity">
            <span role="status">{status}</span>
            {peakDb !== null && (
              <span className="lofi-activity-level" role="meter" aria-label="Insert peak activity"
                aria-valuemin={LOFI_METER_FLOOR_DB} aria-valuemax={0} aria-valuenow={Math.round(peakDb)}
                aria-valuetext={peakDb === LOFI_METER_FLOOR_DB ? "−60 dBFS or less" : `${Math.round(peakDb)} dBFS`}
                style={{ "--lofi-peak": (peakDb - LOFI_METER_FLOOR_DB) / -LOFI_METER_FLOOR_DB } as CSSProperties} />
            )}
          </div>
        </div>
        <span>Modeled traces. Live activity uses measured insert peaks.</span>
      </figcaption>
    </figure>
  );
}

function LiveMotionPlot({ bank, target }: { bank: LofiBank; target: MixerInsertTarget }) {
  const activity = useLofiActivity(target);
  return <MotionPlot bank={bank} activity={activity} />;
}

export function LofiMotionPlot({ bank, target, active }: {
  bank: LofiBank;
  target: MixerInsertTarget | null;
  active: boolean;
}) {
  if (!target) return <MotionPlot bank={bank} active={active} />;
  const { generation, revision, track, insert } = target;
  return <LiveMotionPlot key={`${generation}:${revision}:${track}:${insert}`} bank={bank} target={target} />;
}
