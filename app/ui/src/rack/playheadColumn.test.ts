import { describe, expect, it } from "vitest";
import type { GridLayout } from "./gridModel";
import { columnHasHit, createRepaint, flashAt } from "./playheadColumn";

describe("flashAt", () => {
  it("is nearly white on the hit and settles before the next step", () => {
    // The curve the owner approved in #546, to the nearest 1/255.
    for (const [progress, white] of [[0, 0.95], [0.1, 0.7533], [0.25, 0.5933], [0.5, 0.491], [1, 0.4534]]) {
      expect(Math.abs(flashAt(progress, false) - white), `at ${progress}`).toBeLessThan(0.51 / 255);
    }
  });

  it("changes only by what a pixel can show, so its tail is still", () => {
    const values = Array.from({ length: 241 }, (_, tick) => flashAt(tick / 240, false));
    const moves = values.slice(1).map((value, i) => values[i] - value).filter((move) => move !== 0);
    expect(Math.min(...moves)).toBeGreaterThan(0.999 / 255);
    expect(new Set(values.slice(210)).size).toBe(1);
  });

  it("holds one level with reduced motion", () => {
    for (const progress of [0, 0.3, 1]) expect(flashAt(progress, true)).toBe(0.6);
  });
});

describe("columnHasHit", () => {
  it("finds a lit step, even a silent one, but not in a roll row or past a row's end", () => {
    const cells = [[null, 0.5], [null, null, 0], [1, 1, 1, 1]];
    const roll = [null, null, new Float32Array(7)];
    expect([0, 1, 2, 3].map((step) => columnHasHit(cells, roll, step))).toEqual([false, true, true, false]);
  });
});

describe("createRepaint", () => {
  const layout = (dpr: number): GridLayout => ({ rows: 2, steps: 16, cell: 28, gap: 6, dpr });
  const cells = new Float32Array(7);

  it("repaints everything for new cells, and then only the columns the playhead left and entered", () => {
    const canvas = { width: 1092, height: 140 };
    const repaint = createRepaint(canvas);
    const all = { from: 0, to: 1092 };
    // Step 3's band starts at 3 * 34 - 3 + 4 = 103 CSS pixels and is 34 wide.
    expect(repaint(cells, layout(2), 3)).toEqual(all);
    expect(repaint(cells, layout(2), 3), "a fading hit").toEqual({ from: 206, to: 274 });
    expect(repaint(cells, layout(2), 4), "the next step").toEqual({ from: 206, to: 342 });
    expect(repaint(cells, layout(2), 0), "a loop").toEqual({ from: 2, to: 342 });
    expect(repaint(cells, layout(2), null), "a stop").toEqual({ from: 2, to: 70 });
    expect(repaint(cells, layout(2), 1), "a start").toEqual({ from: 70, to: 138 });
    expect(repaint(cells.slice(), layout(2), 1), "an edit").toEqual(all);
    canvas.height = 208; // a resize clears the canvas
    expect(repaint(cells, layout(2), 1)).toEqual(all);
  });

  it("takes whole device pixels at a fractional scale, inside the canvas", () => {
    const repaint = createRepaint({ width: 683, height: 88 });
    repaint(cells, layout(1.25), 1);
    // 35 and 69 CSS pixels are 43.75 and 86.25 device pixels.
    expect(repaint(cells, layout(1.25), 1)).toEqual({ from: 43, to: 87 });
    repaint(cells, layout(1.25), 15);
    expect(repaint(cells, layout(1.25), 15)).toEqual({ from: 638, to: 682 });
  });
});
