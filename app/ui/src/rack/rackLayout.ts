export type RowSize = "full" | "slim" | "thin" | "hair";
type Row = Readonly<{ top: number; height: number }>;
type Step = Readonly<{ left: number; width: number }>;

export type RackLayout = Readonly<{
  rows: readonly Row[];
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
const MIN_STEP = 18;
const GAP = 5;

/** Only the maximized editor can trade the other rows' names for more room.
 * The height here excludes the rack title, padding and collapsed lower strip. */
export function maximizedRows(rowCount: number, isCompact: boolean, availableHeight: number) {
  const heights = isCompact ? compact : normal;
  const room = Math.floor(availableHeight) - heights.full;
  const others = Math.max(0, rowCount - 1);
  const rowSize = room - others * heights.thin < 240 ? "hair" : "thin";
  return { rowSize, openHeight: Math.max(0, room - others * heights[rowSize]) } as const;
}

/** Integer CSS pixels. Row heights include the spacing between channels.
 * The open editor occupies its own interval below a full-height channel. */
export function rackLayout(input: RackInput): RackLayout {
  const { rowCount, rowSize, openRow, availableWidth, steps } = input;
  const heights = input.compact ? compact : normal;
  const hasOpenRow = openRow !== null && openRow >= 0 && openRow < rowCount;
  const closedHeight = rowSize === "hair" && !hasOpenRow ? heights.thin : heights[rowSize];
  const rows: Row[] = [];
  let open: RackLayout["open"] = null;
  let height = 0;
  for (let row = 0; row < rowCount; row++) {
    const rowHeight = row === openRow ? heights.full : closedHeight;
    rows.push({ top: height, height: rowHeight });
    height += rowHeight;
    if (row === openRow) {
      open = { row, top: height, height: Math.max(0, Math.round(input.openHeight)) };
      height += open.height;
    }
  }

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
  return { rows, open, height, steps: columns, gap, width };
}
