import { describe, expect, it } from "vitest";
import type { WireNote } from "../api/notes";
import { IPC_LIMITS } from "../api/generated/contract";
import { drawCursorEdit, drawCursorNote, moveDrawCursor, startDrawCursor } from "./drawCursor";
import { NoteStore } from "./noteStore";
import type { ToolContext } from "./tools";
import type { RollView } from "./view";

const view: RollView = { tickPx: 0.1, keyPx: 14, scrollTick: 350, topKey: 70.5, width: 800, height: 280 };
const maxTicks = IPC_LIMITS.maxSteps * 240;
const note = (fields: Partial<WireNote> = {}): WireNote => ({
  id: 1, channel: 1, tick: 480, key: 60, length: 240, velocity: Math.fround(0.8), slide: false, ...fields,
});
const context = (notes: WireNote[], options: Partial<ToolContext> = {}): ToolContext => {
  const store = new NoteStore();
  store.load(1, notes);
  let id = 0;
  return { store, channel: 1, tool: "draw", grid: 240, lastLength: 240, view, newId: () => --id, ...options };
};

describe("Draw cursor", () => {
  it("starts at a visible grid line and keeps movement inside the editable keyboard and timeline", () => {
    const first = startDrawCursor(view, 240);
    expect(first).toEqual({ tick: 480, key: 60 });
    expect(moveDrawCursor(first, 240, 1, -1)).toEqual({ tick: 720, key: 59 });
    expect(moveDrawCursor({ tick: 0, key: 0 }, 240, -1, -1)).toEqual({ tick: 0, key: 0 });
    expect(moveDrawCursor({ tick: maxTicks - 240, key: 127 }, 240, 1, 1))
      .toEqual({ tick: maxTicks - 240, key: 127 });
    expect(moveDrawCursor({ tick: 480, key: 60 }, 320, 0, 0)).toEqual({ tick: 320, key: 60 });
  });

  it("hits the top note at the cell's start or the first off-grid note inside it, ignoring ghosts", () => {
    const ctx = context([
      note({ id: 2, tick: 390, length: 360 }),
      note({ id: 3, tick: 475 }),
      note({ id: 4, tick: 479, channel: 2 }),
      note({ id: 5, tick: 750, length: 12 }),
      note({ id: 6, tick: 960 }),
    ]);
    expect(drawCursorNote(ctx, { tick: 480, key: 60 })?.id).toBe(3);
    expect(drawCursorNote(ctx, { tick: 720, key: 60 })?.id).toBe(2);
    ctx.store.apply({ add: [], update: [], delete: [2] });
    expect(drawCursorNote(ctx, { tick: 720, key: 60 })?.id).toBe(5);
    expect(drawCursorNote(ctx, { tick: 720, key: 61 })).toBeNull();
  });

  it("inserts with Draw defaults and follows the voice when scale snapping changes its pitch", () => {
    const ctx = context([], { scale: { root: 0, scale: "major" }, lastLength: 360, slide: true });
    const cell = { tick: 720, key: 61 };
    const result = drawCursorEdit(ctx, cell, "enter");
    const drawn = note({ id: -1, tick: 720, length: 360, velocity: 0.8, slide: true });
    expect(result).toEqual({ edit: { add: [drawn], update: [], delete: [] }, select: [-1], cursor: { tick: 720, key: 60 } });
    if (result?.edit) ctx.store.apply(result.edit);
    expect(drawCursorEdit(ctx, cell, "enter")).toEqual({
      edit: null, select: [-1], lastLength: 360, cursor: { tick: 720, key: 60 },
    });
  });

  it("applies the mouse chord and inversion defaults as one insert", () => {
    const ctx = context([], { chord: { name: "major", inversion: 1 } });
    const result = drawCursorEdit(ctx, { tick: 720, key: 60 }, "enter");
    expect(result?.edit?.add.map((voice) => voice.key)).toEqual([72, 64, 67]);
    expect(result?.select).toEqual([-1, -2, -3]);
    expect(result?.cursor).toEqual({ tick: 720, key: 72 });
  });

  it("edits only the item under the cursor with bounded length, even when other notes are selected", () => {
    const ctx = context([note(), note({ id: 2, key: 61 })]);
    const cell = { tick: 480, key: 60 };
    ctx.store.setSelection([2]);
    expect(drawCursorEdit(ctx, cell, "enter")).toEqual({ edit: null, select: [1], lastLength: 240, cursor: cell });
    expect(drawCursorEdit(ctx, cell, "shorten")).toBeNull();
    expect(drawCursorEdit(ctx, cell, "lengthen")).toEqual({
      edit: { add: [], update: [note({ length: 480 })], delete: [] }, lastLength: 480,
    });
    expect(drawCursorEdit(ctx, cell, "remove")?.edit).toEqual({ add: [], update: [], delete: [1] });
    expect(drawCursorEdit(ctx, { ...cell, key: 62 }, "remove")).toBeNull();
    ctx.store.apply({ add: [], update: [note({ length: 100 })], delete: [] });
    expect(drawCursorEdit(ctx, cell, "shorten")).toBeNull();
    ctx.store.apply({ add: [], update: [note({ length: maxTicks - 120 })], delete: [] });
    expect(drawCursorEdit(ctx, cell, "lengthen")?.edit?.update[0].length).toBe(maxTicks);
  });
});
