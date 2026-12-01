import { useId, useMemo, useRef } from "react";
import { useBoxSize } from "../controls/gesture";
import { demoInput, effectiveHoldRate, modelCrusher, type BitcrusherBank } from "./bitcrusherModel";

const LEFT = 26;
const HEIGHT = 145;
const TOP = 12;
const BOTTOM = 117;
const y = (amplitude: number) => (TOP + BOTTOM) / 2 - amplitude * 44;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const rateLabel = (rate: number) => rate < 1000 ? `${number.format(rate)} Hz` : `${number.format(rate / 1000)} kHz`;

function plotPaths(samples: ReturnType<typeof modelCrusher>, right: number) {
  const dry: string[] = [];
  const output: string[] = [];
  const held: string[] = [];
  for (const [index, sample] of samples.entries()) {
    const x = (LEFT + (right - LEFT) * index / (samples.length - 1)).toFixed(2);
    const command = index === 0 ? "M" : "L";
    dry.push(`${command}${x},${y(sample.dry).toFixed(2)}`);
    output.push(`${command}${x},${y(sample.output).toFixed(2)}`);
    if (index > 0) held.push(`H${x}`);
    if (index === 0) held.push(`M${x},${y(sample.held).toFixed(2)}`);
    else if (sample.held !== samples[index - 1].held) held.push(`V${y(sample.held).toFixed(2)}`);
  }
  return { dry: dry.join(""), output: output.join(""), held: held.join("") };
}

export function BitcrusherPlot({ bank, sampleRate, active }: { bank: BitcrusherBank; sampleRate: number; active: boolean }) {
  const box = useRef<HTMLElement>(null);
  const { w } = useBoxSize(box);
  const caption = useId();
  const clip = useId();
  const width = Math.max(110, w);
  const right = width - 10;
  const samples = useMemo(() => modelCrusher(demoInput(sampleRate, bank[1]), bank, active), [bank, sampleRate, active]);
  const paths = useMemo(() => plotPaths(samples, right), [samples, right]);
  const milliseconds = (samples.length - 1) / sampleRate * 1000;
  const ticks = width < 220 ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1];

  return (
    <figure ref={box} className="bitcrusher-plot">
      <svg viewBox={`0 0 ${width} ${HEIGHT}`} role="img"
        aria-label={active ? "Modeled dry input, held steps and mixed output" : "Modeled dry input and bypassed output"}
        aria-describedby={caption}>
        <defs>
          <clipPath id={clip}><rect x={LEFT} y={TOP} width={right - LEFT} height={BOTTOM - TOP} /></clipPath>
        </defs>
        <g className="bitcrusher-grid">
          {[-1, 0, 1].map(level => (
            <g key={level}>
              <line x1={LEFT} x2={right} y1={y(level)} y2={y(level)} />
              <text x={LEFT - 5} y={y(level) + 3} textAnchor="end">{level}</text>
            </g>
          ))}
          {ticks.map(tick => {
            const x = LEFT + (right - LEFT) * tick;
            return (
              <g key={tick}>
                <line x1={x} x2={x} y1={TOP} y2={BOTTOM} />
                <text x={x} y="135" textAnchor={tick === 0 ? "start" : tick === 1 ? "end" : "middle"}>
                  {number.format(tick * milliseconds)}{tick === 1 ? " ms" : ""}
                </text>
              </g>
            );
          })}
        </g>
        <g clipPath={`url(#${clip})`}>
          {active && <path className="bitcrusher-held" d={paths.held} />}
          <path className="bitcrusher-output" d={paths.output} />
          <path className="bitcrusher-input" d={paths.dry} />
        </g>
      </svg>
      <figcaption id={caption}>
        <div className="bitcrusher-legend">
          <span className="bitcrusher-input">Dry input</span>
          {active && <span className="bitcrusher-held">Held</span>}
          <span className="bitcrusher-output">{active ? "Mixed output" : "Bypassed output"}</span>
        </div>
        <span>{rateLabel(effectiveHoldRate(sampleRate, bank[1]))} nominal at {rateLabel(sampleRate)}</span>
        <span>Generated input · modeled filters, jitter and dither</span>
      </figcaption>
    </figure>
  );
}
