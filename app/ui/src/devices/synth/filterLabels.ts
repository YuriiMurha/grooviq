/** Leave the 5 px handle and its stroke inside the graph at both ends.
 * Use the same three decades (20 Hz to 20 kHz) for the curve and the drag. */
export function frequencyAxis(width: number) {
  const inset = Math.min(8, width / 2);
  const span = Math.max(1, width - 2 * inset);
  const fx = (frequency: number) => inset + Math.log10(frequency / 20) / 3 * span;
  const xf = (x: number) => 20 * Math.pow(10, Math.max(0, Math.min(1, (x - inset) / span)) * 3);
  return { fx, xf };
}

const EDGE_INSET = 4;
// Manrope's 11 px numerals and capitals occupy about 8 px above the baseline.
const BASELINE_BELOW_ZERO = 11;
const BOTTOM_INSET = 3;
const FREQUENCY_BAND_HEIGHT = 16;
const TICK_BASELINE_INSET = 4;
const DB_TOP = 24;
const DB_BOTTOM = -36;

export function filterAxis(height: number) {
  const bandTop = Math.max(0, height - FREQUENCY_BAND_HEIGHT);
  const top = Math.min(10, bandTop);
  // Keep the scale's floor at the axis boundary even when the stopband falls farther.
  const yd = (db: number) =>
    top + ((DB_TOP - Math.min(DB_TOP + 3, Math.max(DB_BOTTOM, db))) / (DB_TOP - DB_BOTTOM)) * (bandTop - top);
  return { top, bandTop, tickBaseline: Math.max(0, height - TICK_BASELINE_INSET), yd };
}

export function zeroDbLabel(width: number, plotBottom: number, cutoffX: number, zeroY: number) {
  // The response can still cross the label after the handle itself has cleared it.
  const atRight = cutoffX < width / 2;
  return {
    x: atRight ? width - EDGE_INSET : EDGE_INSET,
    y: Math.min(zeroY + BASELINE_BELOW_ZERO, Math.max(0, plotBottom - BOTTOM_INSET)),
    textAnchor: atRight ? "end" as const : "start" as const,
  };
}
