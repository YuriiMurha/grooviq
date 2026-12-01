import { useId, useRef } from "react";
import { useBoxSize } from "../controls/gesture";
import { TILT_HZ, tiltDecibels, type FattenerBank } from "./fattenerModel";

const HEIGHT = 152;
const LEFT = 40;
const TOP = 14;
const BOTTOM = HEIGHT - 23;
const FLOOR_HZ = 20;
const LEVELS = [6, 3, 0, -3, -6];

const levelY = (db: number) => TOP + (7 - db) / 14 * (BOTTOM - TOP);

export function FattenerTilt({ bank, sampleRate }: { bank: FattenerBank; sampleRate: number }) {
  const box = useRef<HTMLDivElement>(null);
  const { w } = useBoxSize(box);
  const title = useId();
  const caption = useId();
  const right = w - 18;
  const ceilingHz = Math.min(20000, sampleRate / 2);
  const span = Math.log(ceilingHz / FLOOR_HZ);
  const frequencyX = (hz: number) => LEFT + Math.log(hz / FLOOR_HZ) / span * (right - LEFT);
  const frequencyTicks = w >= 300 ? [20, 100, TILT_HZ, 5000, ceilingHz] : [20, TILT_HZ, ceilingHz];
  const neutralY = levelY(0);
  const flat = bank[0] === 0 || bank[1] === 0;
  const response = Array.from({ length: 97 }, (_, index) => {
    const frequency = FLOOR_HZ * Math.exp(span * index / 96);
    return `${frequencyX(frequency).toFixed(2)},${levelY(tiltDecibels(frequency, sampleRate, bank)).toFixed(2)}`;
  }).join(" ");
  const direction = flat ? "Flat" : bank[1] > 0 ? "Favours high frequencies" : "Favours low frequencies";

  return (
    <figure className="fattener-tilt">
      <div className="fattener-plot" ref={box}>
        {w > LEFT + 18 && (
          <svg viewBox={`0 0 ${w} ${HEIGHT}`} role="img" aria-labelledby={title} aria-describedby={caption}>
            <title id={title}>{`Colour tilt preview. ${direction}`}</title>
            {LEVELS.map((level) => (
              <g key={level}>
                <line className={level === 0 ? "fattener-reference" : "fattener-grid"} x1={LEFT} x2={right} y1={levelY(level)} y2={levelY(level)} />
                <text x={LEFT - 6} y={levelY(level)} textAnchor="end" dominantBaseline="central">
                  {level === 6 ? "+6 dB" : level > 0 ? `+${level}` : level}
                </text>
              </g>
            ))}
            {frequencyTicks.map((frequency, index) => {
              const x = frequencyX(frequency);
              const label = frequency < 1000 ? frequency : `${Number((frequency / 1000).toFixed(1))}k`;
              const anchor = index === 0 ? "start" : index === frequencyTicks.length - 1 ? "end" : "middle";
              return (
                <g key={frequency}>
                  <line className={frequency === TILT_HZ ? "fattener-pivot" : "fattener-grid"} x1={x} x2={x} y1={TOP} y2={BOTTOM} />
                  <text x={x} y={HEIGHT - 7} textAnchor={anchor}>{index === 0 ? "20 Hz" : label}</text>
                </g>
              );
            })}
            {!flat && <polygon className="fattener-fill" points={`${LEFT},${neutralY} ${response} ${right},${neutralY}`} />}
            <polyline className={flat ? "fattener-response is-neutral" : "fattener-response"} points={response} />
          </svg>
        )}
      </div>
      <figcaption id={caption}>
        <span className="fattener-legend">
          <span className="fattener-key">Neutral</span>
          <span className="fattener-key is-response">Tilt contribution</span>
        </span>
        <span>Colour weighted by Amount. Preview excludes compression and saturation.</span>
      </figcaption>
    </figure>
  );
}
