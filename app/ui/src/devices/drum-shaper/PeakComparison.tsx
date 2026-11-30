import { useId, useRef, useState } from "react";
import { DEMO_PEAKS } from "./demoPeaks";
import { peakPlot, peakY, PLOT_HEIGHT, PLOT_WIDTH } from "./peakPlot";

const DEMO = peakPlot(DEMO_PEAKS);
const DEMO_DURATION_SECONDS = 2;
const db = (peak: number) => (20 * Math.log10(peak)).toFixed(1);
const dryPeak = db(Math.max(...DEMO_PEAKS.map(([dry]) => dry)));
const processedPeak = db(Math.max(...DEMO_PEAKS.map(([, processed]) => processed)));
const GRID = [12, 0, -24, -48];
const FIRST_DB = GRID[0];
const AXIS_GUTTER = 32;

export function PeakComparison() {
  const title = useId();
  const source = useId();
  const clip = useId();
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
      <div className="ds-scope">
        <div className="ds-legend"><span>Dry</span><span>Processed</span></div>
        <svg
          viewBox={`0 0 ${AXIS_GUTTER + PLOT_WIDTH + 6} ${PLOT_HEIGHT + 20}`}
          role="img"
          aria-label={demo
            ? `Aligned dry and processed peaks. Dry peak ${dryPeak} dBFS. Processed peak ${processedPeak} dBFS.`
            : "Dry and processed peak comparison"}
          aria-describedby={source}
        >
          <g transform={`translate(${AXIS_GUTTER} 5)`}>
            {GRID.map((level) => (
              <g key={level}>
                <text x={-6} y={FIRST_DB - level} textAnchor="end" dominantBaseline="middle">{level}</text>
                <line className="ds-grid" x2={PLOT_WIDTH} y1={FIRST_DB - level} y2={FIRST_DB - level} />
              </g>
            ))}
            <text x={-6} y={PLOT_HEIGHT + 11} textAnchor="end">dBFS</text>
            {demo && (
              <g key={play} className="ds-demo-traces">
                <defs>
                  <clipPath id={clip}>
                    <rect className="ds-sweep" y={-3} width={PLOT_WIDTH} height={PLOT_HEIGHT + 6} />
                  </clipPath>
                </defs>
                <g clipPath={`url(#${clip})`}>
                  <polygon className="ds-difference" points={DEMO.difference} />
                  <polyline className="ds-processed" points={DEMO.processed} />
                  <polyline className="ds-dry" points={DEMO.dry} />
                </g>
                <line className="ds-cursor" y2={peakY(0)} />
                <text y={PLOT_HEIGHT + 11}>0 s</text>
                <text x={PLOT_WIDTH} y={PLOT_HEIGHT + 11} textAnchor="end">{DEMO_DURATION_SECONDS} s</text>
              </g>
            )}
          </g>
        </svg>
      </div>
      <p id={source} className="ds-signal-source" role="status">
        {demo ? "Silent demo · Kick Punch" : "Live insert signal unavailable"}
      </p>
    </figure>
  );
}
