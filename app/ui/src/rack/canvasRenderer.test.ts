import { rackLayout } from "./rackLayout";
import { expect, test } from "vitest";
import { createCanvasRenderer } from "./canvasRenderer";
import { createGlRenderer } from "./glRenderer";
import { buildInstances, type GridLayout } from "./gridModel";
import type { Palette, Rgba } from "./palette";

const layout: GridLayout = { ...rackLayout({ rowCount: 1, steps: 1, availableWidth: 28, rowSize: "full", compact: false, openRow: null, openHeight: 0 }), dpr: 1 };
const surface: Rgba = [0, 0, 0, 1];
const cases: { offset: Palette["offset"]; secondInk: boolean }[] = [
  { offset: [0, 0], secondInk: false },
  { offset: [2, 2], secondInk: true },
  { offset: [2, 0], secondInk: true },
  { offset: [0, 2], secondInk: true },
];

test.each(cases)("draws the second ink only with a nonzero offset ($offset)", ({ offset, secondInk }) => {
  const fills: string[] = [];
  const context = {
    fillStyle: "",
    fill() { fills.push(this.fillStyle); },
    fillRect() { this.fill(); },
    setTransform() {},
    clearRect() {},
    beginPath() {},
    rect() {},
    roundRect() {},
    save() {},
    clip() {},
    restore() {},
  };
  const canvas = { width: 28, height: 28, getContext: () => context } as unknown as HTMLCanvasElement;
  const palette: Palette = {
    inks: [[1, 0, 0, 1]],
    inksB: [[0, 1, 0, 1]],
    stepA: surface,
    stepB: surface,
    stepLit: surface,
    focus: surface,
    offset,
    radius: 4,
    missing: [],
  };

  createCanvasRenderer(canvas).draw(buildInstances(layout, [[1]], [0], null), layout, palette, null, 0);

  const cellFills = ["rgba(0, 0, 0, 1)", "rgba(255, 0, 0, 1)"];
  expect(fills).toEqual(secondInk ? ["rgba(0, 255, 0, 1)", ...cellFills] : cellFills);
});

const open: GridLayout = { ...rackLayout({ rowCount: 3, steps: 4, availableWidth: 200, rowSize: "slim",
  compact: false, openRow: 1, openHeight: 100 }), dpr: 1.5 };
const palette: Palette = {
  inks: [surface], inksB: [surface], stepA: surface, stepB: surface, stepLit: surface,
  focus: surface, offset: [0, 0], radius: 4, missing: [],
};

test("2D clears the open area below the channel after painting the playhead", () => {
  const calls: unknown[] = [];
  const ctx = new Proxy({
    clearRect: (...args: number[]) => calls.push(args),
    fill: () => calls.push("paint"),
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) });
  const canvas = { width: 312, height: 315, getContext: () => ctx } as unknown as HTMLCanvasElement;
  createCanvasRenderer(canvas).draw(buildInstances(open, [], [], null), open, palette, 2, 0);
  expect(calls.at(-2)).toBe("paint");
  expect(calls.at(-1)).toEqual([-4, 71, 208, 100]);
});

test("WebGL clears only the editor inside the repainted band, in bottom-up device pixels", () => {
  const calls: unknown[] = [];
  const gl = new Proxy({
    COLOR_BUFFER_BIT: 16384,
    isContextLost: () => false,
    scissor: (...args: number[]) => calls.push(args),
    clear: (mask: number) => calls.push(mask),
    drawArraysInstanced: () => calls.push("paint"),
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => true) });
  const canvas = { width: 312, height: 315, getContext: () => gl } as unknown as HTMLCanvasElement;
  const renderer = createGlRenderer(canvas)!;
  const data = buildInstances(open, [], [], null);
  renderer.draw(data, open, palette, 2, 0);
  expect(calls.slice(-3)).toEqual(["paint", [0, 52, 312, 150], 16384]);
  renderer.draw(data, open, palette, 2, 0.6);
  // Step 2 spans CSS x=103..149, with 3 px of band and 4 px of canvas edge.
  expect(calls.slice(-3)).toEqual(["paint", [156, 52, 78, 150], 16384]);
});
