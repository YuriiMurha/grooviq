import type { Page } from "@playwright/test";
import { expect, project, soundsFor, test } from "./fixture";
import { nextFrame, sessionNotes, twoChannels } from "./rollHelpers";

const scene = project(["Kick"], {}, { nextId: 5, arrangement: {
  tracks: [{ id: 2, name: "Hits and percussion from the intro", color: 2, mute: false }],
  clips: [], audioAssets: [], loopRegion: null,
} });
test.use({ seed: { project: scene, files: soundsFor(["Kick"]) } });

test("the empty hint leaves the track name and the first click clear", async ({ app }, info) => {
  const hint = app.locator(".playlist-empty");
  const grid = app.getByRole("application", { name: "Playlist clips" });
  await expect(grid).toHaveAttribute("aria-disabled", "false");
  await app.evaluate(() => { document.documentElement.dataset.theme = "slate-system"; });
  for (const [width, height] of [[1280, 800], [900, 560], [640, 400]]) {
    await app.setViewportSize({ width, height });
    await nextFrame(app);
    await expect(hint).toBeInViewport();
    const area = (await hint.boundingBox())!;
    const name = (await app.locator(".playlist-track-name").first().boundingBox())!;
    const box = (await grid.boundingBox())!;
    expect.soft(area.x >= name.x + name.width + 8 || area.y >= name.y + name.height + 8).toBe(true);
    expect.soft(area.y + area.height).toBeLessThanOrEqual(box.y + box.height + 1);
    await app.screenshot({ path: info.outputPath(`empty-${width}.png`) });
  }
  const area = (await hint.boundingBox())!;
  await app.mouse.click(area.x + 10, area.y + area.height / 2);
  await expect(hint).toBeHidden();
  await expect(app.locator(".playlist-status [role=status]")).toHaveText("1 clips");
});

const box = (page: Page) => page.getByRole("combobox", { name: "Find anything" });
const result = (page: Page) => page.getByRole("dialog", { name: "Find anything" }).getByRole("option").first();
async function find(page: Page, query: string) {
  await page.keyboard.press(await page.evaluate(() => /^Mac/.test(navigator.platform) ? "Meta+k" : "Control+k"));
  await expect(box(page)).toBeFocused();
  await box(page).fill(query);
}
async function run(page: Page, query: string) {
  await find(page, query);
  await expect(result(page)).toHaveAttribute("aria-disabled", "false");
  await box(page).press("Enter");
  await expect(box(page)).toBeHidden();
}

test.describe("Note tools", () => {
  test.use({ seed: { project: twoChannels([{ id: 1, channel: 1, tick: 100, length: 240, velocity: 0.8, key: 60 }]) } });

  test("a closed roll cannot edit notes, reveal opens it, and Delete only changes tools", async ({ app, mock }) => {
    const grid = app.getByRole("group", { name: "Piano roll note grid" });
    const before = await sessionNotes(mock);
    await find(app, "quantize");
    await expect(result(app)).toHaveAttribute("aria-disabled", "true");
    await box(app).press("Enter");
    await expect(box(app)).toBeFocused();
    await expect(grid).toBeHidden();
    await box(app).press("Shift+Enter");
    await expect(grid).toBeVisible();
    expect(await sessionNotes(mock)).toEqual(before);
    await run(app, "quantize");
    await expect.poll(async () => (await sessionNotes(mock))[0][1]).toBe(0);
    await app.keyboard.press("F6");
    await run(app, "delete tool");
    await expect(grid).toBeFocused();
    expect(await sessionNotes(mock)).toHaveLength(1);
    await run(app, "chord");
    await expect(app.getByRole("dialog", { name: "Chord" })).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(grid).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(grid).toBeHidden();
  });
});

test("hidden Playlist actions cannot edit the selected clip", async ({ app, mock }) => {
  await app.setViewportSize({ width: 640, height: 400 });
  const canvas = app.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await canvas.click({ position: { x: 45, y: 30 } });
  await expect(app.getByRole("button", { name: "Duplicate clip" })).toBeEnabled();
  await app.keyboard.press("F7");
  await expect(canvas).toBeHidden();
  await find(app, "duplicate clip");
  await expect(result(app)).toHaveAttribute("aria-disabled", "true");
  await box(app).press("Enter");
  await expect(box(app)).toBeFocused();
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
  await box(app).press("Shift+Enter");
  await expect(canvas).toBeVisible();
  await run(app, "duplicate clip");
  await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(2);
  await run(app, "slice tool clips");
  await expect(canvas).toBeFocused();
});
