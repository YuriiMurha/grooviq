import type { WireNote } from "../api/notes";
import type { ChannelView, PatternView } from "../api/project";
import { FLAG_BAR, FLAG_FOCUS, STRIDE, type GridLayout } from "./gridModel";

// Plain steps are notes too. The view and its cells arrive together, before
// the asynchronous note preview, so switching patterns cannot flash an empty row.
export function emptySynth(channel: Pick<ChannelView, "kind" | "id" | "roll">, cells: PatternView["cells"]) {
  return channel.kind === "synth" && !channel.roll && !cells[channel.id]?.some(value => value !== null);
}

// A roll channel's row in the step grid: one well across the row and a thin bar per note, in the
// same records the grid's renderers draw (so it is drawn in the same pass as the steps).

/** A note bar's height, and the space kept above and below the bars, in CSS pixels. */
export const BAR_HEIGHT = 3;
const PAD = 4;
const MIN_BAR = 2;
const TICKS_PER_STEP = 240;

/** The records of row `row` for `channel`'s notes: the well first (with the focus ring if
 * `focused`), then the bars. Bars run from where a note starts to a gap before where it ends,
 * cut at the pattern's end; higher keys sit higher in the row. */
export function rollInstances(
  layout: GridLayout,
  row: number,
  notes: WireNote[],
  channel: number,
  ink: number,
  focused: boolean,
): Float32Array {
  const end = layout.steps.length * TICKS_PER_STEP;
  const edge = (tick: number) => {
    if (tick >= end) return layout.width + layout.gap;
    const column = layout.steps[Math.floor(tick / TICKS_PER_STEP)];
    return column.left + (tick % TICKS_PER_STEP) / TICKS_PER_STEP * (column.width + layout.gap);
  };
  const mine = notes.filter((n) => n.channel === channel && n.tick < end);
  const out = new Float32Array((1 + mine.length) * STRIDE);
  const { top, height } = layout.cells[row];
  out.set([0, top, layout.width, height, ink, -1, focused ? FLAG_FOCUS : 0], 0);
  if (mine.length === 0) return out;

  let lo = 127;
  let hi = 0;
  for (const n of mine) {
    lo = Math.min(lo, n.key);
    hi = Math.max(hi, n.key);
  }
  const pad = Math.min(PAD, Math.floor((height - BAR_HEIGHT) / 4));
  const room = height - 2 * pad - BAR_HEIGHT;
  let o = STRIDE;
  for (const n of mine) {
    const x = Math.min(layout.width - MIN_BAR, edge(n.tick));
    const right = edge(n.tick + n.length) - layout.gap;
    const y = top + pad + (hi === lo ? room / 2 : ((hi - n.key) / (hi - lo)) * room);
    out.set([x, y, Math.max(MIN_BAR, right - x), BAR_HEIGHT, ink, n.velocity, FLAG_BAR], o);
    o += STRIDE;
  }
  return out;
}
