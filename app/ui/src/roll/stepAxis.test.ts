import { describe, expect, it } from "vitest";
import { pageForStep, rackColumns, rackLayout } from "../rack/rackLayout";
import { alignSteps, resizeView, wheelView } from "./stepAxis";
import { toScreen, toWorld, type RollView } from "./view";

const view: RollView = { tickPx: 0.1, scrollTick: 245, topKey: 74, keyPx: 14, width: 456, height: 110 };

describe("the rack and Notes time axis", () => {
  it("reveals pitch without returning to an earlier page on resize", () => {
    const page = alignSteps(view, rackColumns(456, 64), 437);
    const focus = { tick: 0, key: 48, length: 240 };
    const next = resizeView({ ...page, height: 66 }, focus, true);
    expect(next.scrollTick).toBe(page.scrollTick);
    expect(next.tickPx).toBe(page.tickPx);
    expect(next.topKey).toBeLessThan(page.topKey);
    expect(resizeView(page, focus, false).scrollTick).toBe(0);
    expect(resizeView({ ...view, tickPx: 6 }, null, true).tickPx).toBe(6);
  });
  it.each([[1, 1420], [3, 1273], [16, 511.75], [16, 960], [32, 1187], [64, 456]])(
    "keeps %i step edges inside half a pixel of their rack positions across %i px", (count, width) => {
      const layout = rackColumns(width, count);
      const aligned = alignSteps({ ...view, width }, layout, 0);
      expect(aligned.scrollTick).toBe(0);
      expect(aligned.topKey).toBe(view.topKey);
      for (const [i, step] of layout.steps.entries()) {
        const x = toScreen(aligned, i * 240, 60).x;
        const end = toScreen(aligned, (i + 1) * 240, 60).x;
        expect(Math.abs(x - step.left)).toBeLessThanOrEqual(0.500001);
        expect(Math.abs(end - layout.gap - step.left - step.width)).toBeLessThanOrEqual(0.500001);
        expect(Math.floor(toWorld(aligned, step.left + step.width / 2, 0).tick / 240)).toBe(i);
      }
    });

  it("follows a manual offset, a page turn, the partial last page and the loop", () => {
    const rack = rackLayout({ rowCount: 7, openRow: 2, rowSize: "slim", availableWidth: view.width,
      compact: true, steps: 64, openHeight: 180 });
    const manual = alignSteps(view, rack, 116.5);
    expect(toScreen(manual, 6 * 240, 60).x).toBeCloseTo(rack.steps[6].left - 116.5);
    const page = pageForStep(rack, 35, 116.5);
    const paged = alignSteps(manual, rack, page);
    expect(toScreen(paged, 35 * 240, 60).x).toBeCloseTo(rack.steps[35].left - page);
    const last = alignSteps(paged, rack, pageForStep(rack, 63, page));
    expect(toScreen(last, 64 * 240, 60).x - rack.gap).toBeCloseTo(view.width);
    expect(alignSteps(last, rack, 9999)).toBe(last);
    expect(alignSteps(last, rack, -5).scrollTick).toBe(0);
  });

  it("vertical scrolling keeps the pitch of a single wide step", () => {
    const aligned = alignSteps(view, rackColumns(1440, 1), 0);
    const moved = wheelView(aligned, 0, 28);
    expect(moved).toMatchObject({ detached: false, view: { topKey: 72, tickPx: 6, scrollTick: 0 } });
  });

  it("disconnects on time scroll or zoom, and resynchronizes to the current page without moving keys", () => {
    const rack = rackColumns(456, 64);
    const aligned = alignSteps(view, rack, 46);
    const moved = wheelView(aligned, 40, -28);
    expect(moved.detached).toBe(true);
    const zoom = wheelView(moved.view, 0, -160, 212);
    expect(zoom.detached).toBe(true);
    expect(toWorld(zoom.view, 212, 0).tick).toBeCloseTo(toWorld(moved.view, 212, 0).tick);
    const back = alignSteps(zoom.view, rack, 230);
    expect(back.scrollTick).toBeCloseTo(2400);
    expect(back.topKey).toBe(76);
    expect(back.tickPx).toBe(aligned.tickPx);
  });

  it("leaves a hidden or empty grid alone until it measures", () => {
    expect(alignSteps(view, rackColumns(0, 16), 0)).toBe(view);
    expect(alignSteps(view, rackColumns(750, 0), 0)).toBe(view);
  });
});
