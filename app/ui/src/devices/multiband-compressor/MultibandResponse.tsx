import type { ReactNode } from "react";
import { BAND_NAMES, crossoverMagnitudes, transferLevel, type MultibandBand, type MultibandBank } from "./multibandModel";

const bandIndices = [0, 1, 2] as const;
const TRACE_STEPS = 128;
const plot = { left: 36, right: 348, top: 8, bottom: 96 };
const x = (fraction: number) => plot.left + fraction * (plot.right - plot.left);
const y = (fraction: number) => plot.bottom - fraction * (plot.bottom - plot.top);

type Tick = readonly [position: number, label: string];

function Schematic({ label, horizontal, vertical, children }: {
  label: string;
  horizontal: readonly Tick[];
  vertical: readonly Tick[];
  children: ReactNode;
}) {
  return (
    <svg className="multiband-plot" viewBox="0 0 360 116" role="img" aria-label={label}>
      {vertical.map(([position, text]) => (
        <g key={text}>
          <line x1={plot.left} x2={plot.right} y1={y(position)} y2={y(position)} />
          <text x={plot.left - 5} y={y(position)} textAnchor="end" dominantBaseline="central">{text}</text>
        </g>
      ))}
      {horizontal.map(([position, text]) => (
        <g key={text}>
          <line x1={x(position)} x2={x(position)} y1={plot.top} y2={plot.bottom} />
          <text x={x(position)} y={plot.bottom + 13} textAnchor="middle">{text}</text>
        </g>
      ))}
      {children}
    </svg>
  );
}

function trace(point: (fraction: number, index: number) => number): string {
  return Array.from({ length: TRACE_STEPS + 1 }, (_, index) => {
    const fraction = index / TRACE_STEPS;
    return `${index === 0 ? "M" : "L"}${x(fraction).toFixed(2)},${y(point(fraction, index)).toFixed(2)}`;
  }).join(" ");
}

type CrossoverProps = {
  splits: readonly [number, number];
  sampleRate: number;
  band: MultibandBand;
};

export function MultibandCrossover({ splits, sampleRate, band }: CrossoverProps) {
  const maximum = Math.min(24_000, sampleRate * 0.49);
  const frequencyRange = maximum / 20;
  const frequencyPosition = (frequency: number) => Math.log(frequency / 20) / Math.log(frequencyRange);
  const frequencyTicks = [30, 100, 300, 1000, 3000, 10_000, 20_000]
    .filter(frequency => frequency < maximum)
    .map(frequency => [frequencyPosition(frequency), frequency < 1000 ? String(frequency) : `${frequency / 1000}k`] as const);
  const magnitudes = Array.from({ length: TRACE_STEPS + 1 }, (_, index) =>
    crossoverMagnitudes(20 * frequencyRange ** (index / TRACE_STEPS), splits, sampleRate));
  const crossoverY = (decibels: number) => (Math.max(-40, decibels) + 40) / 42;

  return (
    <figure className="multiband-response">
      <Schematic
        label="Schematic crossover magnitudes in dB by frequency in Hz"
        horizontal={frequencyTicks}
        vertical={[-36, -24, -12, -6, 0].map(tick => [crossoverY(tick), tick === 0 ? "0 dB" : String(tick)])}
      >
        {splits.map(frequency => (
          <line className="multiband-cutoff" key={frequency} x1={x(frequencyPosition(frequency))}
            x2={x(frequencyPosition(frequency))} y1={plot.top} y2={plot.bottom} />
        ))}
        {[...bandIndices.filter(index => index !== band), band].map(index => (
          <path key={index} className="multiband-curve" data-band={index} data-focused={index === band}
            d={trace((_, pointIndex) => crossoverY(20 * Math.log10(magnitudes[pointIndex][index])))} />
        ))}
      </Schematic>
      <figcaption>
        <span className="multiband-legend">
          {BAND_NAMES.map((name, index) => <span key={name} data-band={index}>{name}</span>)}
        </span>
        <span>Schematic · Linkwitz–Riley 24 dB/oct</span>
      </figcaption>
    </figure>
  );
}

const transferPosition = (decibels: number) => (decibels + 96) / 99;
const transferTicks = [-90, -60, -30, 0].map(decibels =>
  [transferPosition(decibels), decibels === 0 ? "0 dB" : String(decibels)] as const,
);

export function MultibandTransfer({ bank, band }: { bank: MultibandBank; band: MultibandBand }) {
  const target = trace(fraction => transferPosition(transferLevel(fraction * 99 - 96, band, bank)));
  return (
    <figure className="multiband-response">
      <Schematic label={`${BAND_NAMES[band]} band static transfer, input and output in dB`}
        horizontal={transferTicks} vertical={transferTicks}>
        <path className="multiband-unity" d={`M${x(0)},${y(0)} L${x(1)},${y(1)}`} />
        <path className="multiband-curve" data-band={band} data-focused="true" d={target} />
      </Schematic>
      <figcaption>
        <span>Schematic · static target before trims</span>
        <span>Detector input → band output</span>
      </figcaption>
    </figure>
  );
}
