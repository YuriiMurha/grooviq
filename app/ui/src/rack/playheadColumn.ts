import { EDGE } from "./rackLayout";
import type { PlayMode } from "../api/generated/contract";
import type { GridLayout } from "./gridModel";

// How the playhead's column looks: a light band behind it, its empty steps lighter, and a flash
// on each hit. It is all white mixed in, so no theme colour can clash with it. Both renderers
// take their numbers from here.

/** A step is a sixteenth: 240 ticks. */
export const TICKS_PER_STEP = 240;

/** The band: white at this opacity. */
export const BAND_ALPHA = 0.1;
/** How much white an empty step takes, and a roll row's well inside the band. */
export const EMPTY_LIGHT = 0.2;
/** The unfilled top of a lit step takes this much of the flash. */
export const TOP_SHARE = 0.5;
/** The band reaches this far past the cells on each side, and `EDGE` above and below them. */
const BAND_SIDE = 3;

// The band of a step's column, in the cell records' space.
export const bandLeft = (layout: GridLayout, step: number) => layout.steps[step].left - BAND_SIDE;
export const bandWidth = (layout: GridLayout, step: number) => layout.steps[step].width + 2 * BAND_SIDE;
export const bandHeight = (layout: GridLayout) => layout.height + 2 * EDGE;
/** Its corners run parallel to the cells' corners; square cells have a square band. */
export const bandRadius = (cellRadius: number) => (cellRadius === 0 ? 0 : cellRadius + BAND_SIDE);

/** How much white a lit step takes, `progress` (0..1) of a step after its hit sounds: almost all
 * on the hit, settling before the next step. It moves in steps of 1/255, the least a pixel can
 * show, so an unchanged value needs no new frame. `still` (reduced motion) holds one level. */
export function flashAt(progress: number, still: boolean): number {
  return still ? 0.6 : Math.round((0.45 + 0.5 * Math.exp(-5 * progress)) * 255) / 255;
}

/** Which channels are not heard. As in the engine (`audible` in engine/src/state.rs), a solo
 * silences the other channels even while it is muted itself. */
export function silentRows(channels: { mute: boolean; solo: boolean; stepAudible: boolean }[]): boolean[] {
  const anySolo = channels.some(({ solo }) => solo);
  return channels.map(({ mute, solo, stepAudible }) => !stepAudible || mute || (anySolo && !solo));
}

/** What the grid shows, and how it plays. */
export interface PlayedRows {
  /** Per row, each step's velocity, or `null` without a hit. */
  cells: (number | null)[][];
  /** Per row, the roll preview's records, or `null` for a step row. */
  roll: (Float32Array | null)[];
  /** Per row, whether its channel is not heard. */
  silent: boolean[];
  /** The pattern's swing, 0..1. */
  swing: number;
  /** Only Pattern mode guarantees that the displayed pattern is playing. */
  playMode: PlayMode | null;
}

/** How many ticks into its step a column's hits sound, or `null` when it has none to hear. Swing
 * plays every second step late, as `compile_pattern` does (project/src/compile.rs). The notes of a
 * roll row do not flash, so they do not count. */
export function hitOnset({ cells, roll, silent, swing, playMode }: PlayedRows, step: number, earliest?: number): number | null {
  if (playMode === null || (playMode === "song" && earliest === undefined)) return null;
  // A clip trim, loop or seek can skip the plain onset but still include a swung one.
  const onset = step % 2 === 0 || !Number.isFinite(swing) ? 0
    : Math.round(Math.min(1, Math.max(0, swing)) * (TICKS_PER_STEP / 2));
  if (onset < (earliest ?? 0)) return null;
  for (let row = 0; row < cells.length; row++) {
    if (roll[row] || silent[row] || cells[row][step] == null) continue;
    return onset;
  }
  return null;
}

/** Tells a renderer what a draw has to repaint, in whole device pixels from the canvas's left
 * edge: everything for new cells or a resized (so cleared) canvas, else the span between the old
 * and new columns, inclusive. Canvas 2D can clip out the untouched area between distant bands.
 * The span returned is reused, so that a frame allocates nothing. */
export function createRepaint(
  canvas: { readonly width: number; readonly height: number },
  untouched?: { from: number; to: number },
) {
  const span = { from: 0, to: 0 };
  let cells: Float32Array | null = null;
  let column: number | null = null;
  let width = 0;
  let height = 0;
  return (instances: Float32Array, layout: GridLayout, playhead: number | null): Readonly<typeof span> => {
    const first = Math.min(column ?? Infinity, playhead ?? Infinity);
    const last = Math.max(column ?? -1, playhead ?? -1);
    const whole = instances !== cells || canvas.width !== width || canvas.height !== height || last < 0;
    cells = instances;
    column = playhead;
    width = canvas.width;
    height = canvas.height;
    span.from = whole ? 0 : Math.floor((bandLeft(layout, first) + EDGE) * layout.dpr);
    span.to = whole ? width : Math.min(width, Math.ceil((bandLeft(layout, last) + bandWidth(layout, last) + EDGE) * layout.dpr));
    if (untouched) {
      const jump = !whole && last - first > 1;
      untouched.from = jump ? Math.ceil((bandLeft(layout, first) + bandWidth(layout, first) + EDGE) * layout.dpr) : 0;
      untouched.to = jump ? Math.floor((bandLeft(layout, last) + EDGE) * layout.dpr) : 0;
    }
    return span;
  };
}
