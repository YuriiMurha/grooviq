import type { RackLayout } from "./rackLayout";

// The step grid's geometry and the per-cell records the renderers draw. Pure functions, so the
// grid's behaviour is tested without a canvas.

/** One step of one channel: `row` is the channel's index in the rack, `step` 0-based. */
export interface Cell {
  row: number;
  step: number;
}

/** The grid's shape, in CSS pixels (`dpr` turns them into device pixels). */
export type GridLayout = RackLayout & { readonly dpr: number };
/** The canvas reaches this far past the grid on every side, so the focus ring and the second-ink
 * shadow of an edge cell and the playhead's band are not cut off. The cell records stay in grid
 * space. */
export const EDGE = 4;

/** What the grid says in the hint bar away from a step. */
export const GRID_HINT =
  "The step grid: a row for each channel, a square for each sixteenth. Click a square to add a hit.";
/** The hint for one step (the copy is fixed by the spec). */
export const stepHint = (channel: string, step: number) =>
  `${channel}, step ${step + 1}. Click to add a hit, right-click to clear it, drag up or down to change its velocity.`;

/** The hint for a roll channel's row (the copy is fixed by the spec). */
export const rollHint = (channel: string) => `${channel} has piano-roll notes. Click to open the piano roll.`;

/** Floats per cell record: x, y, w, h, ink index, velocity (-1 when empty), flags. */
export const STRIDE = 7;
/** The cell has keyboard focus. */
export const FLAG_FOCUS = 1;
/** The cell's channel is not heard: a hit in it does not flash. */
export const FLAG_SILENT = 2;
/** The cell is in beats 2 or 4 of a bar (the other off-step colour). */
export const FLAG_BEAT_B = 4;
/** The record is a note bar of a roll row's preview: solid ink, no second-ink shadow. */
export const FLAG_BAR = 8;

/** Steps in a beat: a step is a sixteenth. */
const BEAT_STEPS = 4;
/** Pixels of vertical drag for the whole velocity range. */
const DRAG_RANGE_PX = 100;

/** The largest side and area of the canvas's backing store, in device pixels: within what
 * WebKit and most GPUs accept for a canvas and a WebGL viewport. */
const MAX_SIDE = 8192;
const MAX_AREA = 4096 * 4096;

/** Device pixels per CSS pixel for a canvas this big: the device pixel ratio, lowered when the
 * backing store would pass those limits (the largest grids then draw a little softer). */
export function backingScale(cssWidth: number, cssHeight: number, dpr: number): number {
  let scale = dpr;
  if (cssWidth > 0) scale = Math.min(scale, MAX_SIDE / cssWidth);
  if (cssHeight > 0) scale = Math.min(scale, MAX_SIDE / cssHeight);
  if (cssWidth > 0 && cssHeight > 0) scale = Math.min(scale, Math.sqrt(MAX_AREA / (cssWidth * cssHeight)));
  // Rounding both sides up can cross the area limit at fractional ratios.
  if (Math.round(cssWidth * scale) * Math.round(cssHeight * scale) > MAX_AREA) {
    scale = Math.min(Math.floor(cssWidth * scale) / cssWidth, Math.floor(cssHeight * scale) / cssHeight);
  }
  return scale;
}

/** The cell under a point (CSS pixels from the grid's top left); `null` in a gap or outside. */
export function cellAt(layout: GridLayout, x: number, y: number): Cell | null {
  if (!(x >= 0 && x < layout.width && y >= 0 && y < layout.height)) return null;
  const step = layout.steps.findIndex(column => x >= column.left && x < column.left + column.width);
  if (step < 0) return null;
  const row = layout.cells.findIndex(cell => y >= cell.top && y < cell.top + cell.height);
  if (row < 0) return null;
  return { row, step };
}

/** How much of a lit cell's height its velocity fills, from the bottom. */
export function fillHeight(height: number, velocity: number): number {
  return height * Math.min(1, Math.max(0, velocity));
}

/** One record per cell, row by row (`STRIDE` floats each). `cells[row]` may be shorter than the
 * pattern: the rest is empty. `inks[row]` is the row's ink index (0..5). A row with records in
 * `roll` (a roll channel's preview, from `rollInstances`) shows those instead of its steps.
 * `silent[row]` marks a channel that is not heard. The playhead is not in the records: it moves
 * without rebuilding them. */
export function buildInstances(
  layout: GridLayout,
  cells: (number | null)[][],
  inks: number[],
  focus: Cell | null,
  roll: (Float32Array | null | undefined)[] = [],
  silent: boolean[] = [],
): Float32Array {
  const rows = layout.rows.length, steps = layout.steps.length;
  let size = 0;
  for (let r = 0; r < rows; r++) size += roll[r] ? roll[r]!.length : steps * STRIDE;
  const out = new Float32Array(size);
  let o = 0;
  for (let r = 0; r < rows; r++) {
    const preview = roll[r];
    if (preview) {
      out.set(preview, o);
      o += preview.length;
      continue;
    }
    const row = cells[r];
    const ink = inks[r] ?? 0;
    const band = layout.cells[r];
    const focusStep = focus && focus.row === r ? focus.step : -1;
    const rowFlags = silent[r] ? FLAG_SILENT : 0;
    for (let s = 0; s < steps; s++) {
      const v = row ? row[s] : null;
      let flags = Math.floor(s / BEAT_STEPS) % 2 === 1 ? rowFlags | FLAG_BEAT_B : rowFlags;
      if (s === focusStep) flags |= FLAG_FOCUS;
      const column = layout.steps[s];
      out[o] = column.left;
      out[o + 1] = band.top;
      out[o + 2] = column.width;
      out[o + 3] = band.height;
      out[o + 4] = ink;
      out[o + 5] = v == null ? -1 : v;
      out[o + 6] = flags;
      o += STRIDE;
    }
  }
  return out;
}

/** The velocity after dragging `dy` CSS pixels from `start` (up, a negative `dy`, raises it). */
export function velocityFromDrag(start: number, dy: number): number {
  return Math.min(1, Math.max(0, start - dy / DRAG_RANGE_PX));
}

/** Where focus goes on a key: left and right wrap within the row, up and down stop at the ends,
 * Home and End jump along the row. Any other key leaves it (brought back inside the grid). */
export function nextFocus(focus: Cell, key: string, rows: number, steps: number): Cell {
  const lastRow = Math.max(0, rows - 1);
  const lastStep = Math.max(0, steps - 1);
  const row = Math.min(Math.max(0, focus.row), lastRow);
  const step = Math.min(Math.max(0, focus.step), lastStep);
  const n = lastStep + 1;
  switch (key) {
    case "ArrowRight":
      return { row, step: (step + 1) % n };
    case "ArrowLeft":
      return { row, step: (step - 1 + n) % n };
    case "ArrowDown":
      return { row: Math.min(row + 1, lastRow), step };
    case "ArrowUp":
      return { row: Math.max(row - 1, 0), step };
    case "Home":
      return { row, step: 0 };
    case "End":
      return { row, step: lastStep };
    default:
      return { row, step };
  }
}
