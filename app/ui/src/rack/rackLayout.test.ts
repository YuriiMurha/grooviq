import { describe, expect, it } from "vitest";
import { maximizedRows, openRows, pageForStep, rackLayout } from "./rackLayout";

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

  // Rule 8. Subtract the title, base padding and lower panel from the workspace.
  const large = 716 - 38 - 12 - 118;
  const small = 488 - 32 - 12 - 62;
  it.each([
    [7, false, "full", 227], [9, false, "slim", 220], [10, false, "thin", 330],
    [7, true, "slim", 181], [8, true, "thin", 232],
  ] as const)("fits %i channels in the open rack (compact %s)", (count, compact, rowSize, openHeight) => {
    const available = compact ? small : large;
    const size = openRows(count, compact, available);
    expect(size).toEqual({ rowSize, openHeight });
    expect(rackLayout({ ...rack, ...size, rowCount: count, compact }).height).toBeLessThanOrEqual(available);
  });

  it("uses the largest rows that leave the requested height and preserves the minimum when scrolling", () => {
    expect(openRows(7, false, large, 227)).toEqual({ rowSize: "full", openHeight: 227 });
    expect(openRows(7, false, large, 228)).toEqual({ rowSize: "slim", openHeight: 228 });
    expect(openRows(7, false, large, 300)).toEqual({ rowSize: "thin", openHeight: 300 });
    expect(openRows(7, true, small, 500)).toEqual({ rowSize: "thin", openHeight: 249 });
    expect(openRows(1, true, small)).toEqual({ rowSize: "slim", openHeight: 250 });
    expect(openRows(64, false, large).openHeight).toBe(215);
    expect(openRows(64, true, small).openHeight).toBe(170);
  });

  it.each([
    [37, false, 716 - 38 - 12 - 30],
    [16, true, 488 - 32 - 12 - 26],
  ] as const)("scrolls from %i channels while retaining 240 px for maximized notes", (count, compact, available) => {
    const layout = (rowCount: number) => rackLayout({ ...rack, rowCount, compact, ...maximizedRows(rowCount, compact, available) });
    expect(layout(count - 1).height).toBe(available);
    expect(layout(count).open?.height).toBe(240);
    expect(layout(count).height).toBeGreaterThan(available);
    expect(maximizedRows(count, compact, 180).openHeight).toBe(180 - (compact ? 31 : 40));
    expect(maximizedRows(count, compact, 20).openHeight).toBe(0);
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

it("pages only when a whole step falls outside the viewport, including the last page and loop", () => {
  const layout = rackLayout({ ...rack, availableWidth: 461, steps: 64 });
  expect(pageForStep(layout, 19, 0)).toBe(0);
  expect(pageForStep(layout, 20, 0)).toBe(460);
  expect(pageForStep(layout, 25, 460)).toBe(460);
  expect(pageForStep(layout, 63, 460)).toBe(layout.width - 461);
  expect(pageForStep(layout, 0, layout.width - 461)).toBe(0);
  expect(pageForStep(layout, 6, 70)).toBe(70);
});

it("counts the gap after the last column when packing a page and the canvas edge when checking visibility", () => {
  const packed = rackLayout({ ...rack, availableWidth: 478, steps: 64 });
  expect(pageForStep(packed, 21, 0)).toBe(483);
  const wide = rackLayout({ ...rack, availableWidth: 500, steps: 64 });
  expect(pageForStep(wide, 63, 966)).toBe(966);
  expect(pageForStep(wide, 21, 486)).toBe(486);
  expect(pageForStep(rackLayout({ ...rack, availableWidth: 362 }), 15, 0)).toBe(0);
});

it.each([
  ["full", 31, 25], ["slim", 23, 17], ["thin", 17, 11],
] as const)("keeps the compact %s step three pixels inside its row", (rowSize, pitch, height) => {
  const layout = rackLayout({ ...rack, compact: true, rowSize, openRow: null });
  expect(layout.cells[0]).toEqual({ top: 3, height });
  expect(layout.cells[1]).toEqual({ top: pitch + 3, height });
});
