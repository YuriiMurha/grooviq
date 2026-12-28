export type RowSize = "full" | "slim" | "thin" | "hair";
type Row = Readonly<{ top: number; height: number }>;
type Step = Readonly<{ left: number; width: number }>;

export type RackLayout = Readonly<{
  rows: readonly Row[];
  cells: readonly Row[];
  viewportWidth: number;
  open: (Row & { readonly row: number }) | null;
  height: number;
  steps: readonly Step[];
  gap: number;
  width: number;
}>;

type RackInput = Readonly<{
  rowCount: number;
  rowSize: RowSize;
  compact: boolean;
  openRow: number | null;
  openHeight: number;
  availableWidth: number;
  steps: number;
}>;

const normal = { full: 40, slim: 31, thin: 17, hair: 10 };
const compact = { full: 31, slim: 23, thin: 17, hair: 10 };
const MIN_MAXIMIZED_HEIGHT = 240;
/** The canvas reaches this far past the grid on every side, so the focus ring and the second-ink
 * shadow of an edge cell and the playhead's band are not cut off. The cell records stay in grid
 * space. */
export const EDGE = 4;

const MIN_STEP = 18;
const GAP = 5;

/** Includes the extra padding below the channels. Thin racks omit the Add row. */
export function rackFooterHeight(rowSize: RowSize, isCompact: boolean) {
  if (rowSize === "thin" || rowSize === "hair") return 0;
  return (isCompact ? compact : normal).slim + (rowSize === "full" ? 1 : 0) + 9;
}

export function openRowMinimum(isCompact: boolean) {
  const heights = isCompact ? compact : normal;
  return { plate: heights.full, editor: isCompact ? 170 : 215, other: heights.thin };
}

/** The lower edge can displace the other rows down to thin, never into strips. */
export function openHeightRange(rowCount: number, isCompact: boolean, availableHeight: number, gridBar = 0) {
  const heights = isCompact ? compact : normal;
  // A classic scrollbar shares the compact editor's allowance. Charging it
  // on top of the minimum would push the seventh channel out of the rack.
  const min = Math.max(1, openRowMinimum(isCompact).editor - (isCompact ? gridBar : 0));
  const room = Math.floor(availableHeight) - heights.full - Math.max(0, rowCount - 1) * heights.thin;
  return { min, max: Math.max(min, room) };
}

/** A drag specifies the lower edge in grid space. At a density change all
 * pixels freed by the rows above that edge belong to Notes. */
export function resizeLimits(count: number, row: number, small: boolean, room: number, saved: number | null, gridBar: number) {
  const heights = small ? compact : normal;
  const { min, max } = openHeightRange(count, small, room, gridBar);
  const largest = openRows(count, small, room, min, gridBar).rowSize;
  const top = (size: RowSize) => heights.full + row * heights[size];
  const last = (size: RowSize) => Math.floor(room) - (count - row - 1) * heights[size] - rackFooterHeight(size, small);
  // A height saved in a different window can put the edge above the normal
  // minimum. Preserve those smaller rows until the normal range is reached.
  const normalMin = top(largest) + min;
  const restored = saved === null ? null : openRows(count, small, room, saved, gridBar);
  const start = restored ? top(restored.rowSize) + restored.openHeight : normalMin;
  const edge = { min: Math.min(start, normalMin), max: top("thin") + max };
  const heightAt = (position: number) => {
    const bottom = Math.max(edge.min, Math.min(edge.max, Math.round(position)));
    if (bottom < normalMin && restored) return bottom - top(restored.rowSize);
    if (largest === "full" && bottom <= last("full")) return bottom - top("full");
    if (largest !== "thin" && bottom <= last("slim")) return bottom - top("slim");
    return bottom - top("thin");
  };
  return { min, max, edge, heightAt, largest };
}

/** Both sizing functions take the #1246 workspace budget below the rack title, excluding the
 * 12 px of base padding and the lower panel or its collapsed strip. */
export function openRows(rowCount: number, isCompact: boolean, availableHeight: number, draggedHeight?: number, gridBar = 0) {
  const heights = isCompact ? compact : normal;
  const { min, max } = openHeightRange(rowCount, isCompact, availableHeight, gridBar);
  const requested = draggedHeight === undefined ? min : Math.max(min, Math.round(draggedHeight));
  const preferred = draggedHeight === undefined ? (isCompact ? 250 : 330) : requested;
  const room = Math.floor(availableHeight) - heights.full;
  const others = Math.max(0, rowCount - 1);

  if (!isCompact) {
    const fullRoom = room - others * heights.full - rackFooterHeight("full", isCompact);
    if (fullRoom >= requested) return { rowSize: "full", openHeight: Math.min(preferred, fullRoom) } as const;
  }
  const slimRoom = room - others * heights.slim - rackFooterHeight("slim", isCompact);
  if (slimRoom >= requested) return { rowSize: "slim", openHeight: Math.min(preferred, slimRoom) } as const;
  return { rowSize: "thin", openHeight: Math.min(preferred, max) } as const;
}

/** Only the maximized editor can trade the other rows' names for more room.
 * Once the strips no longer fit, the rack scrolls instead of hiding the notes. */
export function maximizedRows(rowCount: number, isCompact: boolean, availableHeight: number) {
  const heights = isCompact ? compact : normal;
  const room = Math.max(0, Math.floor(availableHeight) - heights.full);
  const others = Math.max(0, rowCount - 1);
  const rowSize = room - others * heights.thin < MIN_MAXIMIZED_HEIGHT ? "hair" : "thin";
  const openHeight = Math.max(Math.min(MIN_MAXIMIZED_HEIGHT, room), room - others * heights[rowSize]);
  return { rowSize, openHeight } as const;
}

/** Integer CSS pixels. Row heights include the spacing between channels.
 * The open editor occupies its own interval below a full-height channel. */
export function rackRows(input: Omit<RackInput, "availableWidth" | "steps">) {
  const { rowCount, rowSize, openRow } = input;
  const heights = input.compact ? compact : normal;
  const hasOpenRow = openRow !== null && openRow >= 0 && openRow < rowCount;
  const closedHeight = rowSize === "hair" && !hasOpenRow ? heights.thin : heights[rowSize];
  const rows: Row[] = [];
  const cells: Row[] = [];
  let open: RackLayout["open"] = null;
  let height = 0;
  for (let row = 0; row < rowCount; row++) {
    const rowHeight = row === openRow ? heights.full : closedHeight;
    rows.push({ top: height, height: rowHeight });
    const inset = rowHeight === 40 ? 4 : rowHeight === 10 ? 2 : 3;
    cells.push({ top: height + inset, height: rowHeight - 2 * inset });
    height += rowHeight;
    if (row === openRow) {
      open = { row, top: height, height: Math.max(0, Math.round(input.openHeight)) };
      height += open.height;
    }
  }

  return { rows, cells, open, height };
}

export function rackColumns(availableWidth: number, steps: number) {
  // Rounding a single pitch before multiplying would move later steps off the notes.
  const gap = steps > 1 ? GAP : 0;
  const width = steps ? Math.max(Math.floor(availableWidth), steps * MIN_STEP + (steps - 1) * gap) : 0;
  const columns: Step[] = [];
  let left = 0;
  for (let step = 1; step <= steps; step++) {
    const next = Math.round(step * (width + gap) / steps);
    columns.push({ left, width: next - left - gap });
    left = next;
  }
  return { steps: columns, gap, width, viewportWidth: Math.floor(availableWidth) };
}

export function rackLayout(input: RackInput): RackLayout {
  return { ...rackRows(input), ...rackColumns(input.availableWidth, input.steps) };
}

/** Scroll by whole pages only when a step leaves the visible columns. Overflow
 * layouts use the minimum step width, so every page has the same pitch. */
export function pageForStep(layout: RackLayout, step: number, left: number): number {
  const column = layout.steps[step];
  if (!column || layout.width <= layout.viewportWidth || layout.viewportWidth <= 0) return 0;
  if (column.left >= left - EDGE && column.left + column.width <= left + layout.viewportWidth + EDGE) return left;
  const count = Math.max(1, Math.floor((layout.viewportWidth + layout.gap) / (column.width + layout.gap)));
  return Math.min(layout.width - layout.viewportWidth, layout.steps[step - step % count].left);
}
