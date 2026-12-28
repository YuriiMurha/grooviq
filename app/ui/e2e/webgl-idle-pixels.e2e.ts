import type { Page } from "@playwright/test";
import { gridCells, colourDistance, expect, grid, pixelsAt, project, soundsFor, test, workspaceReady } from "./fixture";
import { canvas, local, nextFrame, settled, twoChannels } from "./rollHelpers";

const drum = project(["Kick"], { 1: [6] });
const session = twoChannels([
  { id: 1, channel: 1, tick: 1440, length: 480, key: 60, velocity: 0.6 },
  { ...drum.pattern.notes[0], id: 2, channel: 2 },
]);
session.channels[1] = { ...drum.channels[0], id: 2 };

test.use({ keepFrames: false, seed: { project: session, files: soundsFor(["Kick"]) } });

declare global {
  interface Window {
    idleWebglDraws: { roll: number; steps: number };
  }
}

const draws = (page: Page) => page.evaluate(() => window.idleWebglDraws);

test("the idle WebGL roll and step grid retain their pixels through recomposition", async ({ startupPage: app }) => {
  await app.addInitScript(() => {
    const counts = { roll: 0, steps: 0 };
    window.idleWebglDraws = counts;
    const { drawArrays, clear } = WebGL2RenderingContext.prototype;
    WebGL2RenderingContext.prototype.drawArrays = function (mode, first, count) {
      if (mode === this.TRIANGLES && this.canvas instanceof HTMLCanvasElement && this.canvas.matches(".roll-canvas")) {
        counts.roll++;
      }
      drawArrays.call(this, mode, first, count);
    };
    WebGL2RenderingContext.prototype.clear = function (mask) {
      if (this.canvas instanceof HTMLCanvasElement && this.canvas.matches(".step-grid-canvas")) counts.steps++;
      clear.call(this, mask);
    };
  });
  await app.goto("/");
  await workspaceReady(app);
  const settingsButton = app.getByRole("button", { name: /Silent \(QA mode\)/ });
  await app.keyboard.press("F7");
  await expect(canvas(app)).toBeVisible();
  await expect(grid(app)).toBeVisible();
  await expect.poll(async () => Object.values(await draws(app)).every((count) => count > 0), {
    message: "both real WebGL2 renderers drew before sampling",
  }).toBe(true);
  await settled(app);

  for (const [name, surface] of [["piano roll", canvas(app)], ["step grid", grid(app)]] as const) {
    const preserves = await surface.evaluate((el: HTMLCanvasElement) =>
      el.getContext("webgl2")?.getContextAttributes()?.preserveDrawingBuffer);
    expect.soft(preserves, `${name} WebGL2 retains its drawing buffer`).toBe(true);
  }

  const checkPixels = async (phase: string, before: Awaited<ReturnType<typeof draws>>) => {
    await nextFrame(app);
    expect(await draws(app), `${phase}: both canvases are idle`).toEqual(before);
    const roll = await pixelsAt(app, canvas(app), [await local(app, 1680, 60), await local(app, 2160, 60)]);
    const cellPoint = await gridCells(app);
    const steps = await pixelsAt(app, grid(app), [cellPoint(1, 6), cellPoint(1, 7)]);
    expect.soft(colourDistance(roll[0], roll[1]), `${phase}: note vs. empty space in the same row`).toBeGreaterThan(35);
    expect.soft(colourDistance(steps[0], steps[1]), `${phase}: filled vs. empty step in the same row`).toBeGreaterThan(35);
    expect(await draws(app), `${phase}: neither canvas repainted during the screenshots`).toEqual(before);
  };

  const initial = await draws(app);
  await checkPixels("initial idle", initial);

  const settings = app.getByRole("dialog", { name: "Settings" });
  await settingsButton.click();
  await expect(settings).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await settled(app);
  const afterSettings = await draws(app);
  expect(afterSettings.steps, "Settings leaves the step grid idle").toBe(initial.steps);
  await checkPixels("after Settings closes", afterSettings);

  await app.setViewportSize({ width: 1120, height: 760 });
  await settled(app);
  const resized = await draws(app);
  expect(resized.roll, "the viewport resize redraws the roll").toBeGreaterThan(afterSettings.roll);
  await checkPixels("idle after resize", resized);
});
