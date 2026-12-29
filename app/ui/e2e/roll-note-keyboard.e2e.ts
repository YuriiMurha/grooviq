import type { Page } from "@playwright/test";
import { colourDistance, expect, pixelsAt, test } from "./fixture";
import { at, canvas, local, nextFrame, openRoll, sessionNotes, stats, tool, twoChannels } from "./rollHelpers";

const seed = twoChannels([
  { id: 10, channel: 1, tick: 480, key: 60, length: 240, velocity: 0.8 },
  { id: 11, channel: 1, tick: 1000, key: 64, length: 240, velocity: 0.65 },
  { id: 12, channel: 1, tick: 15800, key: 81, length: 240, velocity: 0.5 },
  { id: 13, channel: 2, tick: 0, key: 48, length: 240, velocity: 0.8 },
]);
seed.pattern.steps = 80;
test.use({ seed: { project: seed }, reducedMotion: "reduce" });

const grid = (page: Page) => page.getByRole("group", { name: "Piano roll note grid" });
const status = (page: Page) => page.getByRole("status", { name: "Focused piano roll note" });
const beforeGrid = (page: Page) => page.getByRole("group", { name: "Bass controls" }).getByRole("slider").last();
const readFocusPixel = async (page: Page, tick: number, pitch: number) => {
  const center = await local(page, tick, pitch);
  const { keyPx } = (await stats(page)).view;
  const [pixel] = await pixelsAt(page, canvas(page), [{ x: center.x - 2, y: center.y - keyPx / 2 - 2 }]);
  return pixel;
};
const focusColor = (page: Page) => page.evaluate(() => {
  const probe = document.createElement("span");
  probe.style.color = "var(--grid-focus)";
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color.match(/\d+/g)!.map(Number);
});
const expectFocusPixel = async (page: Page, tick: number, pitch: number, visible: boolean) => {
  const color = await focusColor(page);
  const distance = () => readFocusPixel(page, tick, pitch).then((pixel) => colourDistance(color, pixel));
  if (visible) await expect.poll(distance).toBeLessThan(8);
  else await expect.poll(distance).toBeGreaterThan(50);
};

for (const renderer of ["webgl2", "canvas2d"] as const) {
  test(`note cursor, selection and editing in ${renderer}`, async ({ app, mock, page }, info) => {
    if (renderer === "canvas2d") {
      // The app fixture has already navigated. Reload into the browser's real 2D renderer.
      await page.addInitScript(() => {
        const getContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, options?: unknown) {
          return kind === "webgl2" && this.classList.contains("roll-canvas") ? null : getContext.call(this, kind, options);
        } as typeof getContext;
      });
      await app.reload();
    }
    await app.setViewportSize(renderer === "canvas2d" ? { width: 900, height: 560 } : { width: 1280, height: 800 });
    await openRoll(app);
    await tool(app, "Select").click();
    expect((await stats(app)).renderer).toBe(renderer);
    const keys = app.keyboard;
    const before = await sessionNotes(mock);
    const typing = app.getByRole("button", { name: "Typing keyboard", exact: true });
    if ((await typing.getAttribute("aria-pressed")) === "false") await typing.click();

    await beforeGrid(app).focus();
    await keys.press("Tab");
    await expect(grid(app)).toBeFocused();
    await expect(status(app)).toContainText(/C4.*bar 1.*beat 1.*480 ticks.*240 ticks.*80%.*unselected/i);
    await keys.press("Enter");
    await expect(status(app)).toContainText(/, selected/i);
    await keys.press("ArrowRight");
    await expect(status(app)).toContainText(/E4.*beat 2.*40 ticks.*65%.*unselected/i);
    await expectFocusPixel(app, 1000, 64, true);
    await expectFocusPixel(app, 480, 60, false);
    await app.screenshot({ path: info.outputPath(`${renderer}-focused-and-selected.png`) });

    await keys.press("Shift+Tab");
    await expect(beforeGrid(app)).toBeFocused();
    await expectFocusPixel(app, 1000, 64, false);
    await keys.press("ArrowLeft");
    const previews = (await mock.calls("channel_note")).length;
    await keys.press("z");
    await expect.poll(async () => (await mock.calls("channel_note")).length).toBe(previews + 2);
    await keys.press("Tab");
    await expect(grid(app)).toBeFocused();
    await expect(status(app)).toContainText(/E4.*unselected/i);
    await keys.press("Tab");
    await expect(grid(app)).not.toBeFocused();
    await keys.press("Shift+Tab");
    await expect(grid(app)).toBeFocused();
    await keys.press("z");
    await expect.poll(async () => (await mock.calls("channel_note")).length).toBe(previews + 4);
    await expect(status(app)).toContainText(/E4.*unselected/i);

    await keys.press("Shift+Enter");
    await expect(status(app)).toContainText(/, selected/i);
    await keys.press("Shift+Enter");
    await expect(status(app)).toContainText(/unselected/i);
    await keys.press("ArrowLeft");
    await expect(status(app)).toContainText(/C4.*, selected/i);
    const more = app.getByRole("button", { name: /^More/ });
    await more.click();
    await app.getByRole("menuitem", { name: "Feel", exact: true }).click();
    const panel = app.getByRole("dialog", { name: "Feel", exact: true });
    await expect(panel).toBeVisible();
    await grid(app).focus();
    await keys.press("Escape");
    await expect(panel).toBeHidden();
    await expect(more).toBeFocused();
    await grid(app).focus();
    await expect(status(app)).toContainText(/C4.*, selected/i);
    await keys.press("Escape");
    await expect(status(app)).toContainText(/C4.*unselected/i);
    expect(await mock.calls("notes_edit")).toHaveLength(0);

    await keys.press("ArrowRight");
    await keys.press("Enter");
    await keys.press("Alt+q");
    await expect.poll(() => sessionNotes(mock)).toEqual([
      [1, 480, 240, 60], [1, 960, 240, 64], [1, 15800, 240, 81], [2, 0, 240, 48],
    ]);
    await expect(status(app)).toContainText(/E4.*beat 2, duration.*?, selected/i);
    await keys.press("ControlOrMeta+z");
    await expect.poll(() => sessionNotes(mock)).toEqual(before);
    await expect(status(app)).toContainText(/E4.*40 ticks/i);

    await nextFrame(app);
    const buildCount = (await stats(app)).bufferBuilds;
    await keys.press("ArrowUp");
    await expect(status(app)).toContainText(/E4/i);
    await keys.press("End");
    await expect(status(app)).toContainText(/A5.*bar 5/i);
    await nextFrame(app);
    const end = await local(app, 15800, 81);
    const bounds = (await canvas(app).boundingBox())!;
    expect(end.x).toBeGreaterThanOrEqual(0);
    expect(end.x).toBeLessThan(bounds.width);
    expect(end.y).toBeGreaterThanOrEqual(0);
    expect(end.y).toBeLessThan(bounds.height);
    await keys.press("Home");
    await expect(status(app)).toContainText(/C4/i);
    await nextFrame(app);
    expect((await stats(app)).bufferBuilds).toBe(buildCount);

    await keys.press("Space");
    await expect.poll(async () => (await mock.calls("transport_play")).length).toBe(1);
    await keys.press("Space");
    await expect.poll(async () => (await mock.calls("transport_stop")).length).toBe(1);

    await tool(app, "Select").click();
    // At the minimum step width, 10 ticks can fall less than one pixel
    // inside a note. Aim at its middle after Home reveals a fractional tick.
    const note = await at(app, 600, 60);
    await app.mouse.click(note.x, note.y);
    await keys.press("Delete");
    await expect.poll(() => sessionNotes(mock)).toEqual(before.filter((n) => n[3] !== 60));

    await grid(app).focus();
    await keys.press("Home");
    await expect(status(app)).toContainText(/E4/i);
    const pointerView = (await stats(app)).view.scrollTick;
    const second = await at(app, 1120, 64);
    await app.mouse.move(second.x, second.y);
    await app.mouse.down({ button: "right" });
    await expect.poll(() => sessionNotes(mock)).toEqual(before.filter((n) => n[3] !== 60 && n[3] !== 64));
    await nextFrame(app);
    expect((await stats(app)).view.scrollTick).toBe(pointerView);
    await app.mouse.up({ button: "right" });
    await expect(status(app)).toContainText(/A5/i);
    await nextFrame(app);
    expect((await stats(app)).view.scrollTick).toBe(pointerView);
    await keys.press("End");
    await expect.poll(async () => (await stats(app)).view.scrollTick).toBeGreaterThan(pointerView);
  });
}

test("a lost WebGL context keeps the focused grid and its cursor through the 2D handoff", async ({ app }, info) => {
  await openRoll(app);
  await tool(app, "Select").click();
  expect((await stats(app)).renderer).toBe("webgl2");
  await beforeGrid(app).focus();
  await app.keyboard.press("Tab");
  await app.keyboard.press("Enter");
  await app.keyboard.press("ArrowRight");
  await expectFocusPixel(app, 1000, 64, true);
  await canvas(app).evaluate((el) => {
    const context = (el as HTMLCanvasElement).getContext("webgl2");
    const extension = context?.getExtension("WEBGL_lose_context");
    if (!extension) throw new Error("WEBGL_lose_context is required");
    extension.loseContext();
  });
  await expect.poll(async () => (await stats(app)).renderer).toBe("canvas2d");
  await expect(grid(app)).toBeFocused();
  await expect(status(app)).toContainText(/E4.*unselected/i);
  await expectFocusPixel(app, 1000, 64, true);
  await app.screenshot({ path: info.outputPath("canvas2d-after-context-loss.png") });
});
