/** A single time bin contains both stereo peak magnitudes on the same clock. */
export type PeakPair = readonly [dry: number, processed: number];

export const PLOT_WIDTH = 200;
export const PLOT_HEIGHT = 60;
const TOP_DB = 12;
const FLOOR_DB = -48;

export function peakY(peak: number): number {
  const db = 20 * Math.log10(peak);
  return TOP_DB - Math.min(TOP_DB, Math.max(FLOOR_DB, db));
}

export function peakPlot(pairs: readonly PeakPair[]) {
  const bins = pairs.length === 1 ? [pairs[0], pairs[0]] : pairs;
  const point = (x: number, peak: number) => `${Number(x.toFixed(2))},${Number(peakY(peak).toFixed(2))}`;
  const dry: string[] = [];
  const processed: string[] = [];
  const last = bins.length - 1;
  bins.forEach(([before, after], index) => {
    const x = index / last * PLOT_WIDTH;
    dry.push(point(x, before));
    processed.push(point(x, after));
  });
  return {
    dry: dry.join(" "),
    processed: processed.join(" "),
    difference: dry.concat([...processed].reverse()).join(" "),
  };
}
