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
const MIN_MAXIMIZED_HEIGHT = 240;
const MIN_STEP = 18;
const GAP = 5;

/** Both sizing functions take the room below the rack title, excluding the
 * 12 px of base padding and the lower panel or its collapsed strip. */
export function openRows(rowCount: number, isCompact: boolean, availableHeight: number, draggedHeight?: number) {
  const heights = isCompact ? compact : normal;
  const minimum = isCompact ? 170 : 215;
  const requested = draggedHeight === undefined ? minimum : Math.max(minimum, Math.round(draggedHeight));
  const preferred = draggedHeight === undefined ? (isCompact ? 250 : 330) : requested;
  const room = Math.floor(availableHeight) - heights.full;
  const others = Math.max(0, rowCount - 1);

  // The add-channel row and 9 px of extra padding disappear in thin mode.
  const slimRoom = room - others * heights.slim - heights.slim - 9;
  if (!isCompact) {
    const fullRoom = room - others * heights.full - (heights.slim + 1) - 9;
    if (fullRoom >= requested) return { rowSize: "full", openHeight: Math.min(preferred, fullRoom) } as const;
  }
  if (slimRoom >= requested) return { rowSize: "slim", openHeight: Math.min(preferred, slimRoom) } as const;
  const thinRoom = room - others * heights.thin;
  return { rowSize: "thin", openHeight: Math.max(minimum, Math.min(preferred, thinRoom)) } as const;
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
