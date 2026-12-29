import { colourDistance, expect, pixelsAt, test } from "./fixture";
import { at, canvas, local, nextFrame, openRoll, sessionNotes, settled, stats, tool, twoChannels } from "./rollHelpers";

test.use({
  seed: { project: twoChannels([
    { id: 10, channel: 1, tick: 480, key: 60, length: 240, velocity: 0.8 },
    { id: 11, channel: 2, tick: 240, key: 62, length: 240, velocity: 0.5 },
  ]) },
  reducedMotion: "reduce",
});

test("Draw edits the cursor cell and leaves Tab and Space to the workspace", async ({ app, mock }, info) => {
  await openRoll(app);
  const keys = app.keyboard;
  const grid = app.getByRole("group", { name: "Piano roll note grid" });
  const status = app.getByRole("status", { name: "Focused piano roll note" });
  const beforeGrid = app.getByRole("group", { name: "Bass controls" }).getByRole("slider").last();
  const before = await sessionNotes(mock);

  // F7 now focuses the grid. Going all the way around with Tab selects the
  // other rack channel before reaching the instrument strip again.
  await expect(grid).toBeFocused();
  await keys.press("Shift+Tab");
  await expect(beforeGrid).toBeFocused();
  await keys.press("Tab");
  await expect(grid).toBeFocused();
  await keys.press("ArrowRight");
  await keys.press("ArrowUp");
  await keys.press("ArrowUp");
  expect(await sessionNotes(mock)).toEqual(before);
  await keys.down("Enter");
  await keys.down("Enter");
  await keys.up("Enter");
  const inserted = [before[0], [1, 240, 240, 62], before[1]];
  await expect.poll(() => sessionNotes(mock)).toEqual(inserted);
  await expect(status).toContainText(/D4.*bar 1.*beat 1.*240 ticks.*selected/i);
  expect(await mock.calls("notes_edit")).toHaveLength(1);

  const cursorPixels = async () => {
    const center = await local(app, 240, 62);
    const { keyPx, tickPx } = (await stats(app)).view;
    // The left bracket can overlap the grid's own focus ring after scrolling.
    // Read the right bracket outside the note, across the fractional pixel edge.
    const x = center.x + 240 * tickPx + 1;
    return pixelsAt(app, canvas(app), [1, 2, 3].map(d => ({ x, y: center.y - keyPx / 2 - d })));
  };
  const focusColor = await app.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--grid-focus)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color.match(/\d+/g)!.map(Number);
  });
  const cursorDistance = async () => Math.min(...(await cursorPixels()).map(pixel => colourDistance(focusColor, pixel)));
  await expect.poll(cursorDistance).toBeLessThan(8);
  await app.screenshot({ path: info.outputPath("draw-cursor-desktop.png") });
  await app.setViewportSize({ width: 900, height: 560 });
  await settled(app);
  await expect.poll(cursorDistance).toBeLessThan(8);
  await app.screenshot({ path: info.outputPath("draw-cursor-900x560.png") });

  await canvas(app).hover();
  await app.mouse.wheel(2200, 0);
  const soft = expect.configure({ soft: true });
  await soft.poll(async () => (await stats(app)).view.scrollTick).toBeGreaterThan(240);
  await keys.press("ArrowRight");
  await expect(status).toContainText(/D4.*480 ticks.*empty/i);
  await keys.press("ArrowLeft");
  await expect.poll(cursorDistance).toBeLessThan(8);

  await keys.press("Enter");
  expect(await sessionNotes(mock)).toEqual(inserted);
  expect(await mock.calls("notes_edit")).toHaveLength(1);
  await keys.press("Shift+ArrowLeft"); // Already one snap long.
  expect(await mock.calls("notes_edit")).toHaveLength(1);
  await keys.press("Shift+ArrowRight");
  await expect.poll(() => sessionNotes(mock)).toEqual([before[0], [1, 240, 480, 62], before[1]]);
  await keys.press("ControlOrMeta+z");
  await expect.poll(() => sessionNotes(mock)).toEqual(inserted);
  await expect(status).toContainText(/duration 240 ticks/i);
  await keys.press("ArrowRight");
  await keys.press("Delete");
  expect(await sessionNotes(mock)).toEqual(inserted);
  await keys.press("ArrowDown");
  await keys.press("ArrowDown");
  // The Mac delete key emits Backspace. Leave the D4 note selected and delete C4.
  await keys.press("Backspace");
  await expect.poll(() => sessionNotes(mock)).toEqual([inserted[1], before[1]]);
  await keys.press("ControlOrMeta+z");
  await expect.poll(() => sessionNotes(mock)).toEqual(inserted);
  await keys.press("ArrowUp");
  await keys.press("ArrowUp");
  await keys.press("ArrowLeft");

  await keys.press("Space");
  await expect.poll(async () => (await mock.calls("transport_play")).length).toBe(1);
  await keys.press("Space");
  await expect.poll(async () => (await mock.calls("transport_stop")).length).toBe(1);
  await keys.press("Escape");
  await expect(grid).toBeFocused();
  await expect.poll(cursorDistance).toBeGreaterThan(50);
  await keys.press("Enter");
  await keys.press("Delete");
  await keys.press("Backspace");
  expect(await sessionNotes(mock)).toEqual(inserted);
  await keys.press("ArrowLeft");
  await keys.press("ArrowRight");
  await expect.poll(cursorDistance).toBeLessThan(8);
  await keys.press("Delete");
  await expect.poll(() => sessionNotes(mock)).toEqual(before);
  await expect(status).toContainText(/empty/i);

  await keys.press("Shift+Tab");
  await expect(beforeGrid).toBeFocused();
  await keys.press("Tab");
  await expect(grid).toBeFocused();
  await keys.press("Tab");
  await expect(grid).not.toBeFocused();
  await keys.press("Shift+Tab");
  await expect(grid).toBeFocused();
  await nextFrame(app);
  const draws = (await stats(app)).draws;
  await nextFrame(app);
  expect((await stats(app)).draws).toBe(draws);

  // Mouse editing must still use selection deletion, even with DOM focus on the grid.
  const c4 = await at(app, 540, 60);
  await app.mouse.click(c4.x, c4.y);
  await expect(grid).toBeFocused();
  await keys.press("Backspace");
  await expect.poll(() => sessionNotes(mock)).toEqual([before[1]]);
  await keys.press("ControlOrMeta+z");
  await expect.poll(() => sessionNotes(mock)).toEqual(before);

  await tool(app, "Draw").focus();
  const c4FromToolbar = await at(app, 540, 60);
  await app.mouse.click(c4FromToolbar.x, c4FromToolbar.y);
  await keys.press("Delete");
  await expect.poll(() => sessionNotes(mock)).toEqual([before[1]]);
  await keys.press("ControlOrMeta+z");
  await expect.poll(() => sessionNotes(mock)).toEqual(before);

  const typing = app.getByRole("button", { name: "Typing keyboard", exact: true });
  if ((await typing.getAttribute("aria-pressed")) === "true") await typing.click();
  await grid.focus();
  await keys.press("e");
  await expect(tool(app, "Select")).toHaveAttribute("aria-pressed", "true");
  const c4FromSelect = await at(app, 540, 60);
  await app.mouse.click(c4FromSelect.x, c4FromSelect.y);
  await expect(grid).toBeFocused();
  await keys.press("p");
  await expect(tool(app, "Draw")).toHaveAttribute("aria-pressed", "true");
  await keys.press("Backspace");
  await expect.poll(() => sessionNotes(mock)).toEqual([before[1]]);
});
