import type { Locator } from "@playwright/test";
import { expect, grid, project, soundsFor, test } from "./fixture";
import { lane, settled } from "./rollHelpers";

test.use({
  deviceScaleFactor: 1,
  seed: { project: project(["Kick"], { 1: [1] }), files: soundsFor(["Kick"]) },
});

const dimensions = (locator: Locator) => locator.evaluate((canvas: HTMLCanvasElement) => {
  const { x, y, width, height } = canvas.getBoundingClientRect();
  return {
    bounds: { x, y, width, height },
    backing: [canvas.width, canvas.height],
  };
});

test("the mounted rack and idle velocity lane resize their backing stores on a DPR-only change", async ({ app, mock }) => {
  await app.keyboard.press("F7");
  const rackCanvas = grid(app);
  const laneCanvas = lane(app);
  await expect(rackCanvas).toBeVisible();
  await expect(laneCanvas).toBeVisible();
  await settled(app);
  expect(await mock.eval<boolean>("(m) => m.state.transport.playing")).toBe(false);

  const beforeRack = await dimensions(rackCanvas);
  const beforeLane = await dimensions(laneCanvas);
  expect(await app.evaluate(() => window.devicePixelRatio)).toBe(1);
  for (const { bounds, backing } of [beforeRack, beforeLane]) {
    expect(Math.min(bounds.width, bounds.height)).toBeGreaterThan(0);
    expect(Math.abs(backing[0] - bounds.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(backing[1] - bounds.height)).toBeLessThanOrEqual(1);
  }
  // Override the property in both engines to exercise the eventless path at a fixed viewport.
  const restore = await app.evaluateHandle((value) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value });
    return () => {
      if (descriptor) Object.defineProperty(window, "devicePixelRatio", descriptor);
      else Reflect.deleteProperty(window, "devicePixelRatio");
    };
  }, 2);
  try {
    const doubled = (before: typeof beforeRack) => ({ ...before, backing: before.backing.map((size) => size * 2) });
    await expect.poll(async () => ({ rack: await dimensions(rackCanvas), lane: await dimensions(laneCanvas) }), {
      message: "both backing stores resize without moving either canvas's CSS bounds",
      timeout: 2_000,
      intervals: [100, 200],
    }).toEqual({ rack: doubled(beforeRack), lane: doubled(beforeLane) });
  } finally {
    await restore.evaluate((reset) => reset());
    await restore.dispose();
  }
});
