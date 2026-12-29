import type { Locator, Page } from "@playwright/test";
import { contrastRatio } from "../src/theme/contrast";
import { expect, test, workspaceReady } from "./fixture";
import { nextFrame, sessionNotes, settled, twoChannels } from "./rollHelpers";

async function tabToGrid(page: Page, grid: Locator) {
  for (let step = 0; step < 100; step++) {
    await page.keyboard.press("Tab");
    if (await grid.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error("The note grid must be reachable through natural keyboard navigation");
}

async function expectVisibleFocus(grid: Locator) {
  await expect(grid).toBeFocused();
  await expect(grid).toBeInViewport({ ratio: 0.99 });
  const image = await grid.screenshot({ scale: "css", animations: "disabled" });
  const { foreground, background, matches } = await grid.evaluate(async (element, png) => {
    const canvas = document.createElement("canvas");
    const picture = new Image();
    picture.src = "data:image/png;base64," + png;
    await picture.decode();
    canvas.width = picture.width;
    canvas.height = picture.height;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const ink = (token: string) => {
      context.fillStyle = getComputedStyle(element).getPropertyValue(token).trim();
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b] as const;
    };
    const foreground = ink("--select");
    const background = ink("--bg");
    context.drawImage(picture, 0, 0);
    const { width, height } = canvas;
    // Sample a short inward strip on each edge. Fractional canvas positions can
    // shift which of the first two screenshot pixels contains the solid ink.
    const matches = ["left", "right", "top", "bottom"].map((edge) => {
      for (let d = 0; d < 3; d++) {
        const x = edge === "left" ? d : edge === "right" ? width - 1 - d : Math.floor(width / 2);
        const y = edge === "top" ? d : edge === "bottom" ? height - 1 - d : Math.floor(height / 2);
        const sample = context.getImageData(x, y, 1, 1).data;
        if (foreground.every((v, i) => Math.abs(v - sample[i]) <= 5)) return true;
      }
      return false;
    });
    const rgb = ([r, g, b]: typeof foreground) => [r / 255, g / 255, b / 255] as const;
    return { foreground: rgb(foreground), background: rgb(background), matches };
  }, image.toString("base64"));
  expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(3);
  expect(matches, "left, right, top and bottom keyboard focus edges").toEqual([true, true, true, true]);
}

test.use({ seed: { project: twoChannels([]) } });

test.describe("opening Notes by key", () => {
  test.use({ seed: { project: twoChannels([
    { id: 1, channel: 1, tick: 0, key: 60, length: 240, velocity: 0.8 },
    { id: 2, channel: 1, tick: 480, key: 60, length: 240, velocity: 0.8 },
  ]) } });

  test("F7 from a focused Playlist clip sends Select All and Delete to Notes together", async ({ app, mock }) => {
    const playlist = app.getByRole("region", { name: "Playlist", exact: true });
    const canvas = playlist.getByRole("application", { name: "Playlist clips" });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await canvas.click({ position: { x: 48, y: 32 } });
    await expect(playlist.getByRole("button", { name: /^Duplicate clip/ })).toBeEnabled();
    await expect(canvas).toBeFocused();
    const clips = () => mock.eval<unknown[]>("m => m.state.project.arrangement.clips");
    const before = await clips();
    expect(before).toHaveLength(1);
    expect(await sessionNotes(mock)).toHaveLength(2);
    await app.keyboard.press("F7");
    await expect(app.getByRole("group", { name: "Piano roll note grid" })).toBeFocused();
    await settled(app);
    await app.keyboard.press("ControlOrMeta+KeyA");
    await app.keyboard.press("Delete");
    await expect.poll(() => sessionNotes(mock)).toEqual([]);
    expect(await clips()).toEqual(before);
    expect(await mock.calls("arrangement_edit")).toHaveLength(1);
  });

  test("F7 focuses without arming Delete on the first note", async ({ app, mock }) => {
    const grid = app.getByRole("group", { name: "Piano roll note grid" });
    await app.keyboard.press("F7");
    await expect(grid).toBeFocused();
    await settled(app);
    await app.keyboard.press("Delete");
    await app.keyboard.press("Escape");
    await expect(grid).toHaveCount(0);
    expect(await mock.calls("notes_edit")).toHaveLength(0);
    await app.keyboard.press("F7");
    await settled(app);
    await app.keyboard.press("ControlOrMeta+KeyA");
    await app.keyboard.press("Delete");
    await expect.poll(() => sessionNotes(mock)).toEqual([]);
    expect(await mock.calls("notes_edit")).toHaveLength(1);
  });
});

for (const [width, height] of [[1280, 800], [900, 560]]) {
  test(`keyboard focus stays visible on all edges while resizing from ${width}×${height}`, async ({ app }, info) => {
    await app.setViewportSize({ width, height });
    await workspaceReady(app);
    await app.keyboard.press("F7");
    const grid = app.getByRole("group", { name: "Piano roll note grid" });
    await settled(app);
    await expectVisibleFocus(grid);
    await app.screenshot({ path: info.outputPath(`note-focus-${width}x${height}.png`) });
    await app.keyboard.press("Shift+Tab");
    await tabToGrid(app, grid);
    await app.setViewportSize(width === 900 ? { width: 1280, height: 800 } : { width: 900, height: 560 });
    await settled(app);
    await expectVisibleFocus(grid);
    await app.keyboard.press("F6");
    await nextFrame(app);
    await expect(app.getByRole("button", { name: /^Bass Init/ })).toBeFocused();
  });
}
