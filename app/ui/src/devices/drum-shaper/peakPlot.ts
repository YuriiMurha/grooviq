/** A single time bin contains both stereo peak magnitudes on the same clock. */
export type PeakPair = readonly [dry: number, processed: number];
export type TimedPair = Readonly<{ time: number; peaks: PeakPair }>;

export const PLOT_WIDTH = 200;
export const PLOT_HEIGHT = 60;
export const LIVE_WINDOW_MS = 2000;
const TOP_DB = 12;
const FLOOR_DB = -48;

export function peakY(peak: number): number {
  const db = 20 * Math.log10(peak);
  return TOP_DB - Math.min(TOP_DB, Math.max(FLOOR_DB, db));
}

export function peakPlot(pairs: readonly PeakPair[]) {
  const bins = pairs.length === 1 ? [pairs[0], pairs[0]] : pairs;
  return drawPairs(bins.map((peaks, index) => ({ x: index / (bins.length - 1) * PLOT_WIDTH, peaks })));
}

export function livePeakPlot(history: readonly TimedPair[]) {
  const end = history.at(-1)?.time ?? 0;
  const start = end - LIVE_WINDOW_MS;
  const points = history.filter(({ time }) => time >= start)
    .map(({ time, peaks }) => ({ x: (time - start) / LIVE_WINDOW_MS * PLOT_WIDTH, peaks }));
  if (points.length === 1) points.unshift({ ...points[0], x: PLOT_WIDTH - 1 });
  return drawPairs(points);
}

function drawPairs(points: readonly { x: number; peaks: PeakPair }[]) {
  const point = (x: number, peak: number) => `${Number(x.toFixed(2))},${Number(peakY(peak).toFixed(2))}`;
  const dry: string[] = [];
  const processed: string[] = [];
  points.forEach(({ x, peaks: [before, after] }) => {
    dry.push(point(x, before));
    processed.push(point(x, after));
  });
  return {
    dry: dry.join(" "),
    processed: processed.join(" "),
    difference: dry.concat([...processed].reverse()).join(" "),
  };
}
