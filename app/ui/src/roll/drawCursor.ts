import { IPC_LIMITS } from "../api/generated/contract";
import type { WireNote } from "../api/notes";
import { snapTick } from "./snap";
import { drawNotes, type Step, type ToolContext } from "./tools";
import { KEYS, type RollView } from "./view";

export type DrawCell = Readonly<Pick<WireNote, "tick" | "key">>;
export type DrawAction = "enter" | "remove" | "shorten" | "lengthen";
type DrawEdit = Omit<Step, "gesture" | "preview"> & { cursor?: DrawCell };

// Edits can grow the pattern, just like Draw with the pointer. The engine's note limit is
// maxSteps steps of 240 ticks (project/src/model.rs).
const MAX_TICKS = IPC_LIMITS.maxSteps * 240;

export function moveDrawCursor(cell: DrawCell, grid: number, steps: number, pitches: number): DrawCell {
  const tick = snapTick(cell.tick, grid, "floor") + steps * grid;
  return {
    tick: Math.max(0, Math.min(snapTick(MAX_TICKS - 1, grid, "floor"), tick)),
    key: Math.max(0, Math.min(KEYS - 1, cell.key + pitches)),
  };
}

export function startDrawCursor(view: RollView, grid: number): DrawCell {
  return moveDrawCursor({
    tick: Math.ceil(view.scrollTick / grid) * grid,
    key: Math.floor(view.topKey - view.height / view.keyPx / 2),
  }, grid, 0, 0);
}

/** Prefer the top note sounding at the cell's start. Short off-grid notes inside the cell
 * are reachable too, in start-tick order, even when they never cross a snap line. */
export function drawCursorNote({ store, grid, channel }: Pick<ToolContext, "store" | "grid" | "channel">, cell: DrawCell): WireNote | null {
  const { tick, key } = cell;
  const id = store.hitTest(tick, key, channel) ?? store.boxSelect(tick, tick + grid, key, key, channel)[0];
  return id === undefined ? null : store.get(id) ?? null;
}

export function drawCursorEdit(ctx: ToolContext, cell: DrawCell, action: DrawAction): DrawEdit | null {
  const note = drawCursorNote(ctx, cell);
  if (action === "enter") {
    if (note) return { edit: null, select: [note.id], lastLength: note.length, cursor: cell };
    const add = drawNotes(ctx, cell.tick, cell.key);
    if (!add.length) return null;
    // Scale snap or a chord inversion can place the first voice in another row.
    const cursor = { tick: cell.tick, key: add[0].key };
    const occupied = cursor.key === cell.key ? null : drawCursorNote(ctx, cursor);
    if (occupied) return { edit: null, select: [occupied.id], lastLength: occupied.length, cursor };
    return { edit: { add, update: [], delete: [] }, select: add.map((voice) => voice.id), cursor };
  }
  if (!note) return null;
  if (action === "remove") return { edit: { add: [], update: [], delete: [note.id] } };
  const delta = action === "shorten" ? -ctx.grid : ctx.grid;
  // An imported or recorded note may be shorter than the current snap. Shorten never grows it.
  const length = Math.min(MAX_TICKS, Math.max(Math.min(ctx.grid, note.length), note.length + delta));
  if (length === note.length) return null;
  return { edit: { add: [], update: [{ ...note, length }], delete: [] }, lastLength: length };
}
