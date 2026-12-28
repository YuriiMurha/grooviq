import { describe, expect, it } from "vitest";
import { maximizedRows, rackLayout } from "./rackLayout";

const rack = {
  rowCount: 3, rowSize: "slim", compact: false, openRow: 1, openHeight: 215, availableWidth: 800, steps: 16,
} as const;

describe("rack rows", () => {
  it.each([
    [false, 40, 31], [true, 31, 23],
  ] as const)("keeps the open channel full height and shifts only later rows (compact %s)", (compact, full, slim) => {
    const { rows, open, height } = rackLayout({ ...rack, compact });
    expect(rows).toEqual([
      { top: 0, height: slim },
      { top: slim, height: full },
      { top: slim + full + 215, height: slim },
    ]);
    expect(open).toEqual({ row: 1, top: slim + full, height: 215 });
    expect(height).toBe(2 * slim + full + 215);
  });

  it("reserves no editor space when closed or when the open channel disappears", () => {
    for (const openRow of [null, 3]) {
      const layout = rackLayout({ ...rack, rowSize: "full", openRow });
      expect(layout.open).toBeNull();
      expect(layout.height).toBe(120);
      expect(rackLayout({ ...rack, rowSize: "hair", openRow }).height).toBe(51);
    }
    expect(rackLayout({ ...rack, rowCount: 0 })).toMatchObject({ rows: [], open: null, height: 0 });
  });

  it("includes the open part even on the last row and rounds a dragged height once", () => {
    const layout = rackLayout({ ...rack, rowSize: "thin", openRow: 2, openHeight: 215.7 });
    expect(layout.open).toEqual({ row: 2, top: 74, height: 216 });
    expect(layout.height).toBe(290);
  });

  it("gives up names only below 240 px of maximized editor space", () => {
    const exact = maximizedRows(9, false, 416);
    expect(exact).toEqual({ rowSize: "thin", openHeight: 240 });
    const tight = maximizedRows(9, false, 415);
    expect(tight).toEqual({ rowSize: "hair", openHeight: 295 });
    const layout = rackLayout({ ...rack, ...tight, rowCount: 9, openRow: 0 });
    expect(layout.rows[0].height).toBe(40);
    expect(layout.rows[1]).toEqual({ top: 335, height: 10 });
    expect(layout.height).toBe(415);
    expect(maximizedRows(7, true, 373)).toEqual({ rowSize: "thin", openHeight: 240 });
  });
});

describe("shared step edges", () => {
  it.each([363, 511.75, 900, 1280, 1921])("distributes whole pixels across %i px without drift", availableWidth => {
    const { steps, width, gap } = rackLayout({ ...rack, availableWidth });
    expect(width).toBe(Math.floor(availableWidth));
    const widths = steps.map(step => step.width);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
    let edge = 0;
    for (const [index, step] of steps.entries()) {
      expect(step.left).toBe(edge);
      expect(Number.isInteger(step.width)).toBe(true);
      expect(Math.abs(step.left - index * (width + gap) / steps.length)).toBeLessThanOrEqual(0.5);
      edge += step.width + gap;
    }
    expect(edge - gap).toBe(width);
  });

  it("scrolls long patterns without shrinking any hit below 18 pixels", () => {
    const layout = rackLayout({ ...rack, availableWidth: 900, steps: 64, rowCount: 64 });
    expect(layout.width).toBeGreaterThan(900);
    expect(layout.steps.every(step => step.width === 18)).toBe(true);
    expect(layout.steps.at(-1)!.left + 18).toBe(layout.width);
    expect(rackLayout({ ...rack, steps: 1, availableWidth: 0 }).steps).toEqual([{ left: 0, width: 18 }]);
    expect(rackLayout({ ...rack, steps: 0 })).toMatchObject({ steps: [], width: 0 });
  });
});
