import { useId, useRef, useState } from "react";
import type { MixerInsertTarget } from "../../api/mixer";
import { DisplayInk } from "../controls/DisplayInk";
import { inkVars, useInkId } from "../controls/inkPaint";
import { DEMO_PEAKS } from "./demoPeaks";
import { peakPlot, peakY, PLOT_HEIGHT, PLOT_WIDTH } from "./peakPlot";
import { useLivePeaks } from "./useLivePeaks";

const DEMO = peakPlot(DEMO_PEAKS);
const DEMO_DURATION_SECONDS = 2;
const db = (peak: number) => (20 * Math.log10(peak)).toFixed(1);
const dryPeak = db(Math.max(...DEMO_PEAKS.map(([dry]) => dry)));
const processedPeak = db(Math.max(...DEMO_PEAKS.map(([, processed]) => processed)));
const GRID = [12, 0, -24, -48];
const FIRST_DB = GRID[0];
const AXIS_GUTTER = 32;

function Traces({ dry, processed, difference }: ReturnType<typeof peakPlot>) {
  return (
    <>
      <polygon className="ds-difference" points={difference} />
      <polyline className="ds-processed" points={processed} />
      <polyline className="ds-dry" points={dry} />
    </>
  );
}

type ScopeProps = {
  plot: ReturnType<typeof peakPlot> | null;
  message: string;
  demoRun?: number;
};

function Scope({ plot, message, demoRun }: ScopeProps) {
  const ink = useInkId();
  const source = useId();
  const clip = useId();
  const demo = demoRun !== undefined;
  return (
    <>
      <div className="ds-scope">
        <div className="ds-legend"><span>Dry</span><span>Processed</span></div>
        <svg
          viewBox={`0 0 ${AXIS_GUTTER + PLOT_WIDTH + 6} ${PLOT_HEIGHT + 20}`}
          role="img"
          aria-label={demo
            ? `Aligned dry and processed peaks. Dry peak ${dryPeak} dBFS. Processed peak ${processedPeak} dBFS.`
            : "Dry and processed peak comparison"}
          style={inkVars(ink)}
          aria-describedby={source}
        >
          <DisplayInk id={ink} h={PLOT_HEIGHT} base={PLOT_HEIGHT} top={0} bottom={PLOT_HEIGHT} />
          <g transform={`translate(${AXIS_GUTTER} 5)`}>
            {GRID.map((level) => (
              <g key={level}>
                <text x={-6} y={FIRST_DB - level} textAnchor="end" dominantBaseline="middle">{level}</text>
                <line className="ds-grid" x2={PLOT_WIDTH} y1={FIRST_DB - level} y2={FIRST_DB - level} />
              </g>
            ))}
            <text x={-6} y={PLOT_HEIGHT + 11} textAnchor="end">dBFS</text>
            {plot && (demo ? (
              <g key={demoRun} className="ds-demo-traces">
                <defs>
                  <clipPath id={clip}>
                    <rect className="ds-sweep" y={-3} width={PLOT_WIDTH} height={PLOT_HEIGHT + 6} />
                  </clipPath>
                </defs>
                <g clipPath={`url(#${clip})`}><Traces {...plot} /></g>
                <line className="ds-cursor" y2={peakY(0)} />
              </g>
            ) : <Traces {...plot} />)}
            <text y={PLOT_HEIGHT + 11}>{demo ? "0 s" : "2 s ago"}</text>
            <text x={PLOT_WIDTH} y={PLOT_HEIGHT + 11} textAnchor="end">{demo ? `${DEMO_DURATION_SECONDS} s` : "Now"}</text>
          </g>
        </svg>
      </div>
      <p id={source} className="ds-signal-source" role="status">{message}</p>
    </>
  );
}

const LIVE_MESSAGES = {
  live: "Live insert signal",
  idle: "Live insert idle",
  unavailable: "Live insert signal unavailable",
};

function LiveScope({ target }: { target: MixerInsertTarget }) {
  const { status, plot } = useLivePeaks(target);
  return <Scope message={LIVE_MESSAGES[status]} plot={plot} />;
}

export function PeakComparison({ target }: { target: MixerInsertTarget | null }) {
  const title = useId();
  const replay = useRef<HTMLButtonElement>(null);
  const [demo, setDemo] = useState(false);
  const [play, setPlay] = useState(0);
  return (
    <figure className="ds-signal" aria-labelledby={title}>
      <figcaption>
        <span id={title}>Signal</span>
        <div className="ds-demo-actions">
          {demo && <button className="btn" type="button" onClick={() => { replay.current?.focus(); setDemo(false); }}>Show live</button>}
          <button ref={replay} className="btn" type="button" onClick={() => { setDemo(true); setPlay((count) => count + 1); }}>
            {demo ? "Replay demo" : "Run silent demo"}
          </button>
        </div>
      </figcaption>
      {demo ? <Scope message="Silent demo · Kick Punch" plot={DEMO} demoRun={play} />
        : target ? <LiveScope key={`${target.generation}:${target.revision}:${target.track}:${target.insert}`} target={target} />
        : <Scope message={LIVE_MESSAGES.unavailable} plot={null} />}
    </figure>
  );
}
