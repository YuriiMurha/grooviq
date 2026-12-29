import { rackLayout } from "./rackLayout";
import { describe, expect, it } from "vitest";
import type { GridLayout } from "./gridModel";
import { createRepaint, flashAt, hitOnset, silentRows, type PlayedRows } from "./playheadColumn";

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

describe("silentRows", () => {
  const row = (mute: boolean, solo: boolean) => ({ mute, solo, stepAudible: true });

  it("keeps a closed route dark even if another channel hits the same step", () => {
    expect(silentRows([{ ...row(false, false), stepAudible: false }, row(false, false)])).toEqual([true, false]);
  });

  it("follows the engine: a solo silences the other channels, even while it is muted itself", () => {
    expect(silentRows([row(false, false), row(true, false)])).toEqual([false, true]);
    expect(silentRows([row(false, false), row(false, true), row(false, true)])).toEqual([true, false, false]);
    expect(silentRows([row(false, false), row(true, true)])).toEqual([true, true]);
  });
});

describe("hitOnset", () => {
  const scene: PlayedRows = { cells: [[1, 1, 1, 1]], roll: [null], silent: [false], swing: 0, playMode: "pattern" };
  const onsets = (change: Partial<PlayedRows>) => [0, 1, 2, 3].map((step) => hitOnset({ ...scene, ...change }, step));

  it("finds a lit step, even at velocity 0, but not in a roll row, a silent row or past a row's end", () => {
    const cells = [[null, 0.5], [null, null, 0], [1, 1, 1, 1], [1, 1, 1, 1]];
    const roll = [null, null, new Float32Array(7), null];
    expect(onsets({ cells, roll, silent: [false, false, false, true] })).toEqual([null, 0, 0, null]);
  });

  it("starts every second step as late as the engine's swing plays it", () => {
    expect(onsets({ swing: 0.5 })).toEqual([0, 60, 0, 60]);
    // The nearest whole tick: 80.4 and 81.6.
    expect(onsets({ swing: 0.67 })).toEqual([0, 80, 0, 80]);
    expect(onsets({ swing: 0.68 })).toEqual([0, 82, 0, 82]);
    expect(onsets({ swing: 1 })).toEqual([0, 120, 0, 120]);
    expect(onsets({ swing: 1.5 })).toEqual([0, 120, 0, 120]);
    for (const swing of [-1, NaN, Infinity]) expect(onsets({ swing }), `swing ${swing}`).toEqual([0, 0, 0, 0]);
  });

  it("requires a known mode and an audible window in Song mode", () => {
    expect(hitOnset({ ...scene, playMode: null }, 0, 0)).toBeNull();
    expect(onsets({ playMode: null })).toEqual([null, null, null, null]);
    expect(onsets({ playMode: "song" })).toEqual([null, null, null, null]);
    expect(onsets({ playMode: "pattern" })).toEqual([0, 0, 0, 0]);
  });

  it("excludes hits before a trim, loop or seek, but includes a swung hit on the boundary", () => {
    const song: PlayedRows = { ...scene, playMode: "song", swing: 0.5 };
    expect(hitOnset(song, 0, 0)).toBe(0);
    expect(hitOnset(song, 0, 1)).toBeNull();
    expect(hitOnset(song, 1, 60)).toBe(60);
    expect(hitOnset(song, 1, 61)).toBeNull();
  });
});

describe("createRepaint", () => {
  const layout = (dpr: number): GridLayout => ({ ...rackLayout({ rowCount: 2, steps: 16, availableWidth: 539, rowSize: "full", compact: false, openRow: null, openHeight: 0 }), dpr });
  const cells = new Float32Array(7);

  it("repaints everything for new cells, then the span from the old column to the new one", () => {
    const canvas = { width: 1092, height: 140 };
    const repaint = createRepaint(canvas);
    const all = { from: 0, to: 1092 };
    // Step 3's band starts at 3 * 34 - 3 + 4 = 103 CSS pixels and is 35 wide.
    expect(repaint(cells, layout(2), 3)).toEqual(all);
    expect(repaint(cells, layout(2), 3), "a fading hit").toEqual({ from: 206, to: 276 });
    expect(repaint(cells, layout(2), 4), "the next step").toEqual({ from: 206, to: 344 });
    expect(repaint(cells, layout(2), 0), "a loop").toEqual({ from: 2, to: 344 });
    expect(repaint(cells, layout(2), null), "a stop").toEqual({ from: 2, to: 72 });
    expect(repaint(cells, layout(2), 1), "a start").toEqual({ from: 70, to: 140 });
    expect(repaint(cells.slice(), layout(2), 1), "an edit").toEqual(all);
    canvas.height = 208; // a resize clears the canvas
    expect(repaint(cells, layout(2), 1)).toEqual(all);
  });

  it("skips only the untouched interior of a jump, never a new scene or a stop", () => {
    const gap = { from: 0, to: 0 };
    const repaint = createRepaint({ width: 684, height: 110 }, gap);
    repaint(cells, layout(1.25), 15);
    expect(gap).toEqual({ from: 0, to: 0 });
    repaint(cells, layout(1.25), 1);
    expect(gap).toEqual({ from: 88, to: 638 });
    repaint(cells, layout(1.25), null);
    expect(gap).toEqual({ from: 0, to: 0 });
    repaint(cells, layout(1.25), 0);
    repaint(cells.slice(), layout(1.25), 15);
    expect(gap).toEqual({ from: 0, to: 0 });
  });

  it("takes whole device pixels at a fractional scale, inside the canvas", () => {
    const repaint = createRepaint({ width: 683, height: 88 });
    repaint(cells, layout(1.25), 1);
    // 35 and 70 CSS pixels are 43.75 and 87.5 device pixels.
    expect(repaint(cells, layout(1.25), 1)).toEqual({ from: 43, to: 88 });
    repaint(cells, layout(1.25), 15);
    expect(repaint(cells, layout(1.25), 15)).toEqual({ from: 638, to: 683 });
  });
});
