import { describe, expect, it } from "vitest";
import {
  FLAG_BEAT_B,
  FLAG_FOCUS,
  FLAG_SILENT,
  STRIDE,
  backingScale,
  buildInstances,
  cellAt,
  fillHeight,
  nextFocus,
  velocityFromDrag,
  type GridLayout,
} from "./gridModel";

import { rackLayout } from "./rackLayout";

const grid = (rowCount: number, steps: number, pitch = 25): GridLayout => ({
  ...rackLayout({ rowCount, steps, rowSize: "full", compact: false, openRow: null, openHeight: 0, availableWidth: steps * pitch - 5 }),
  dpr: 2,
});
const LAYOUT = grid(2, 4);

/** One record of the instance buffer as an object, for readable assertions. */
function record(data: Float32Array, index: number) {
  const o = index * STRIDE;
  return {
    x: data[o],
    y: data[o + 1],
    w: data[o + 2],
    h: data[o + 3],
    ink: data[o + 4],
    velocity: data[o + 5],
    flags: data[o + 6],
  };
}

describe("cellAt", () => {
  it("cell_at_maps_points_to_cells_and_gaps_to_null", () => {
    expect(cellAt(LAYOUT, 0, 4)).toEqual({ row: 0, step: 0 });
    expect(cellAt(LAYOUT, 19.9, 35.9)).toEqual({ row: 0, step: 0 });
    // The gap after the first column and after the first row.
    expect(cellAt(LAYOUT, 20, 5)).toBeNull();
    expect(cellAt(LAYOUT, 24.9, 5)).toBeNull();
    expect(cellAt(LAYOUT, 5, 38)).toBeNull();
    expect(cellAt(LAYOUT, 25, 4)).toEqual({ row: 0, step: 1 });
    expect(cellAt(LAYOUT, 3 * 25 + 10, 40 + 10)).toEqual({ row: 1, step: 3 });
    // Outside the grid.
    expect(cellAt(LAYOUT, -1, 5)).toBeNull();
    expect(cellAt(LAYOUT, 5, -0.5)).toBeNull();
    expect(cellAt(LAYOUT, 4 * 25, 5)).toBeNull();
    expect(cellAt(LAYOUT, 5, 2 * 40)).toBeNull();
  });

  it("the grid is as big as its cells and the gaps between them", () => {
    expect(LAYOUT).toMatchObject({ width: 4 * 20 + 3 * 5, height: 80 });
    expect(grid(0, 4)).toMatchObject({ width: 95, height: 0 });
  });
});

describe("backingScale", () => {
  it("backing_store_stays_within_canvas_limits", () => {
    // A usual grid keeps the device pixel ratio.
    expect(backingScale(600, 300, 2)).toBe(2);
    expect(backingScale(600, 300, 1)).toBe(1);
    // A very wide one keeps each side within 8192 device pixels.
    expect(backingScale(8704, 300, 2)).toBeCloseTo(8192 / 8704);
    expect(Math.round(8704 * backingScale(8704, 300, 2))).toBeLessThanOrEqual(8192);
    // The largest grid also keeps the area within 16.7 M pixels (4096 x 4096).
    const s = backingScale(8712, 8712, 2);
    expect(8712 * s * (8712 * s)).toBeLessThanOrEqual(4096 * 4096 + 1);
    // An empty grid has no limit to hit.
    expect(backingScale(0, 0, 2)).toBe(2);
  });
});

describe("buildInstances", () => {
  it("instances_hold_one_record_per_cell_with_velocity_fill", () => {
    const cells = [
      [1, null, 0.5, null],
      [null, 0.25], // shorter than the pattern: the rest is empty
    ];
    const data = buildInstances(LAYOUT, cells, [0, 4], null);
    expect(data.length).toBe(2 * 4 * STRIDE);

    expect(record(data, 0)).toEqual({ x: 0, y: 4, w: 20, h: 32, ink: 0, velocity: 1, flags: 0 });
    expect(record(data, 1).velocity).toBe(-1);
    expect(record(data, 2)).toMatchObject({ x: 50, y: 4, velocity: 0.5 });
    // Second row: its ink, its y.
    expect(record(data, 5)).toMatchObject({ x: 25, y: 44, ink: 4, velocity: 0.25 });
    expect(record(data, 7).velocity).toBe(-1);

    // Lit cells fill from the bottom by velocity.
    expect(fillHeight(20, 1)).toBe(20);
    expect(fillHeight(20, 0.5)).toBe(10);
    expect(fillHeight(20, 0)).toBe(0);
    expect(fillHeight(20, 2)).toBe(20);
  });

  it("the_focus_and_beat_flags_mark_their_cells", () => {
    const cells = [
      [null, null, null, null],
      [null, null, null, null],
    ];
    const layout = grid(2, 8);
    const data = buildInstances(layout, cells, [0, 1], { row: 1, step: 2 });
    const flags = (row: number, step: number) => record(data, row * 8 + step).flags;
    expect(flags(1, 2) & FLAG_FOCUS).toBe(FLAG_FOCUS);
    expect(flags(0, 2) & FLAG_FOCUS).toBe(0);
    // Beats 2 and 4 of a bar (steps 4..7) take the other off-step colour.
    expect(flags(0, 3) & FLAG_BEAT_B).toBe(0);
    expect(flags(0, 4) & FLAG_BEAT_B).toBe(FLAG_BEAT_B);
    expect(flags(1, 7) & FLAG_BEAT_B).toBe(FLAG_BEAT_B);
    // Without focus, no cell is marked.
    const plain = buildInstances(layout, cells, [0, 1], null);
    for (let i = 0; i < 16; i++) expect(record(plain, i).flags & FLAG_FOCUS).toBe(0);
  });

  it("marks_the_steps_of_a_channel_that_is_not_heard", () => {
    const layout = grid(2, 16);
    const bar = Array.from({ length: layout.steps.length }, (_, step) => step % 4 === 1 ? null : 1);
    const data = buildInstances(layout, [bar, bar], [0, 1], { row: 0, step: 0 }, [], [true, false]);
    for (let step = 0; step < layout.steps.length; step++) {
      expect(record(data, step).flags & FLAG_SILENT).toBe(FLAG_SILENT);
      expect(record(data, layout.steps.length + step).flags & FLAG_SILENT).toBe(0);
    }
    expect(record(data, 0).flags & FLAG_FOCUS, "beside the other flags").toBe(FLAG_FOCUS);
  });

  it("the_largest_grid_reads_each_cell_once", () => {
    const layout: GridLayout = grid(256, 256, 34);
    const cells = Array.from({ length: layout.rows.length }, (_, row) =>
      Array.from({ length: layout.steps.length }, (_, step) => ((row + step) % 3 === 0 ? 0.8 : null)),
    );
    const inks = Array.from({ length: layout.rows.length }, (_, row) => row % 6);
    const readsByRow = cells.map(() => new Uint32Array(layout.steps.length));
    let reads = 0;
    const observed = cells.map((row, rowIndex) => new Proxy(row, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) {
          reads++;
          const step = Number(key);
          if (step < layout.steps.length && String(step) === key) readsByRow[rowIndex][step]++;
        }
        return Reflect.get(target, key, receiver);
      },
    }));
    const data = buildInstances(layout, observed, inks, { row: 3, step: 3 });
    const mismatches: string[] = [];
    const cellCount = layout.rows.length * layout.steps.length;
    const expectedLength = cellCount * STRIDE;
    if (data.length !== expectedLength) {
      mismatches.push(`buffer length expected ${expectedLength}, received ${data.length}`);
    }
    if (reads !== cellCount) {
      mismatches.push(`total reads expected ${cellCount}, received ${reads}`);
    }

    const fields = ["x", "y", "w", "h", "ink", "velocity", "flags"] as const;
    // Cap the failure output while still checking every cell.
    const mismatchLimit = 8;
    for (let row = 0; row < layout.rows.length; row++) {
      for (let step = 0; step < layout.steps.length; step++) {
        const cellReads = readsByRow[row][step];
        if (cellReads !== 1 && mismatches.length < mismatchLimit) {
          mismatches.push(`row ${row}, step ${step}, reads expected 1, received ${cellReads}`);
        }
        const actual = record(data, row * layout.steps.length + step);
        const expected = {
          x: step * 34, y: row * 40 + 4, w: 29, h: 32, ink: row % 6,
          velocity: (row + step) % 3 === 0 ? Math.fround(0.8) : -1,
          flags: (Math.floor(step / 4) % 2 === 1 ? FLAG_BEAT_B : 0)
            | (row === 3 && step === 3 ? FLAG_FOCUS : 0),
        };
        for (const field of fields) {
          if (!Object.is(actual[field], expected[field]) && mismatches.length < mismatchLimit) {
            mismatches.push(`row ${row}, step ${step}, ${field} expected ${expected[field]}, received ${actual[field]}`);
          }
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe("velocityFromDrag", () => {
  it("velocity_follows_vertical_drag_and_clamps", () => {
    // Up (a negative dy on screen) raises it; 100 px is the full range.
    expect(velocityFromDrag(0.5, -25)).toBeCloseTo(0.75);
    expect(velocityFromDrag(0.5, 25)).toBeCloseTo(0.25);
    expect(velocityFromDrag(0.5, 0)).toBe(0.5);
    expect(velocityFromDrag(0, -100)).toBe(1);
    expect(velocityFromDrag(0.8, -500)).toBe(1);
    expect(velocityFromDrag(0.2, 500)).toBe(0);
  });
});

describe("nextFocus", () => {
  it("arrow_keys_move_focus_and_wrap_within_a_row", () => {
    expect(nextFocus({ row: 0, step: 0 }, "ArrowRight", 3, 16)).toEqual({ row: 0, step: 1 });
    expect(nextFocus({ row: 0, step: 15 }, "ArrowRight", 3, 16)).toEqual({ row: 0, step: 0 });
    expect(nextFocus({ row: 1, step: 0 }, "ArrowLeft", 3, 16)).toEqual({ row: 1, step: 15 });
    expect(nextFocus({ row: 1, step: 4 }, "ArrowDown", 3, 16)).toEqual({ row: 2, step: 4 });
    // Clamps across rows.
    expect(nextFocus({ row: 2, step: 4 }, "ArrowDown", 3, 16)).toEqual({ row: 2, step: 4 });
    expect(nextFocus({ row: 0, step: 4 }, "ArrowUp", 3, 16)).toEqual({ row: 0, step: 4 });
    expect(nextFocus({ row: 1, step: 4 }, "ArrowUp", 3, 16)).toEqual({ row: 0, step: 4 });
    // Home and End go to the ends of the row; other keys leave it.
    expect(nextFocus({ row: 1, step: 4 }, "Home", 3, 16)).toEqual({ row: 1, step: 0 });
    expect(nextFocus({ row: 1, step: 4 }, "End", 3, 16)).toEqual({ row: 1, step: 15 });
    expect(nextFocus({ row: 1, step: 4 }, "a", 3, 16)).toEqual({ row: 1, step: 4 });
    // A focus left outside a grid that shrank comes back inside.
    expect(nextFocus({ row: 5, step: 40 }, "ArrowRight", 3, 16)).toEqual({ row: 2, step: 0 });
  });
});

describe("roll rows", () => {
  it("roll_rows_replace_their_steps_with_the_preview", async () => {
    const { rollInstances } = await import("./rollPreview");
    const layout: GridLayout = grid(3, 4, 34);
    const note = { id: 1, channel: 7, tick: 240, length: 480, velocity: 1, key: 62, slide: false };
    const preview = rollInstances(layout, 1, [note], 7, 2, false);
    const out = buildInstances(layout, [[0.5], [1, 1, 1, 1], []], [0, 2, 3], null, [null, preview]);
    // Rows 0 and 2 keep a record per step; row 1 is its well and one bar, and none of its steps.
    expect(out.length).toBe((4 + 2 + 4) * STRIDE);
    expect(Array.from(out.subarray(4 * STRIDE, 6 * STRIDE))).toEqual(Array.from(preview));
    expect(out[6 * STRIDE + 1]).toBe(2 * 40 + 4);
  });
});

describe("shared rack geometry", () => {
  it.each([1, 1.5, 2])("hits exactly the painted cells across an open row at %sx", async dpr => {
    const { rollInstances } = await import("./rollPreview");
    for (const rowSize of ["slim", "thin", "hair"] as const) {
      const layout = { ...rackLayout({ rowCount: 4, steps: 16, rowSize, compact: false,
        openRow: 1, openHeight: 215, availableWidth: 813 }), dpr };
      const data = buildInstances(layout, [[], [], [], []], [], { row: 2, step: 13 });
      const { top, height } = layout.open!;
      expect(cellAt(layout, 10, top)).toBeNull();
      expect(cellAt(layout, 10, top + height - 1)).toBeNull();
      for (let row = 0; row < 4; row++) {
        const { top: y, height: h } = layout.cells[row];
        for (let step = 0; step < 16; step++) {
          const { left: x, width: w } = layout.steps[step];
          const cell = record(data, row * 16 + step);
          expect(cell).toMatchObject({ x, y, w, h });
          expect(Boolean(cell.flags & FLAG_FOCUS)).toBe(row === 2 && step === 13);
          expect(cellAt(layout, x, y)).toEqual({ row, step });
          expect(cellAt(layout, x + w - 1 / dpr, y + h - 1 / dpr)).toEqual({ row, step });
          expect(cellAt(layout, x + w, y)).toBeNull();
          expect(cellAt(layout, x, y + h)).toBeNull();
        }
        const note = { id: 1, channel: 7, tick: 13 * 240, length: 240, velocity: 1, key: 62, slide: false };
        const bars = rollInstances(layout, row, [note], 7, 2, true);
        expect(record(bars, 0)).toMatchObject({ y, h, flags: FLAG_FOCUS });
        const bar = record(bars, 1);
        expect(bar.x).toBe(layout.steps[13].left);
        expect(bar.w).toBe(layout.steps[13].width);
        expect(bar.y).toBeGreaterThanOrEqual(y);
        expect(bar.y + bar.h).toBeLessThanOrEqual(y + h);
      }
    }
  });

  it("keeps rounded backing stores within both dimension and pixel limits", () => {
    for (const [width, height] of [[5891, 10463], [3489, 5531], [12800, 10460], [5342, 4421]]) {
      const scale = backingScale(width, height, 2);
      const w = Math.round(width * scale), h = Math.round(height * scale);
      expect(Math.max(w, h)).toBeLessThanOrEqual(8192);
      expect(w * h).toBeLessThanOrEqual(4096 ** 2);
    }
  });
});
