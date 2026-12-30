import { expect, project, soundsFor, test } from "./fixture";
import { nextFrame } from "./rollHelpers";

test.use({ seed: { project: project(["Kick"]), files: soundsFor(["Kick"]), audioLog: [],
  midi: { inputs: ["Keys", "Pads"], disabled: ["Pads"] } } });

test("Settings follows the output across resizes and keeps the last control reachable", async ({ app }, info) => {
  const panel = app.getByRole("dialog", { name: "Settings" });
  const button = app.getByRole("button", { name: /^Settings/ });
  await button.click();
  const guard = panel.getByRole("checkbox", { name: /Stop playback/ });
  await expect(panel.getByRole("switch", { name: "Pads" })).toBeVisible();
  for (const [width, height] of [[1280, 800], [640, 400], [450, 280], [900, 560]]) {
    await app.setViewportSize({ width, height });
    await nextFrame(app);
    await expect(panel).toBeInViewport({ ratio: 0.99 });
    const opener = (await button.boundingBox())!;
    const box = (await panel.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(opener.y + opener.height);
    expect(box.x + box.width).toBeGreaterThan(opener.x);
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await panel.evaluate(el => { el.scrollTop = 0; });
    await app.screenshot({ path: info.outputPath(`settings-${width}.png`), scale: "css" });
    await guard.scrollIntoViewIfNeeded();
    await expect(guard).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole("button", { name: "Close Settings" })).toBeInViewport({ ratio: 1 });
  }
  await app.keyboard.press("Escape");
  await expect(button).toBeFocused();
});

test("an outside click dismisses Settings and reaches the tempo field", async ({ app, mock }) => {
  const panel = app.getByRole("dialog", { name: "Settings" });
  await app.getByRole("button", { name: /^Settings/ }).click();
  await panel.getByRole("button", { name: "Test tone" }).click();
  const tempo = app.getByRole("textbox", { name: "BPM" });
  await tempo.click();
  await expect(panel).toBeHidden();
  await expect(tempo).toBeFocused();
  await expect.poll(async () => (await mock.calls("test_tone")).map(c => c.args.on)).toEqual([true, false]);
});

test("the output button toggles Settings and the neighbouring meter dismisses it", async ({ app }) => {
  const panel = app.getByRole("dialog", { name: "Settings" });
  const button = app.getByRole("button", { name: /^Settings/ });
  await button.click();
  await expect(panel.getByRole("radio", { name: /System default/ })).toBeFocused();
  await button.click();
  await expect(panel).toBeHidden();
  await button.click();
  await expect(panel.getByRole("radio", { name: /System default/ })).toBeFocused();
  await app.getByRole("img", { name: "Master level meter" }).click();
  await expect(panel).toBeHidden();
});

test("the Project menu opener can close Settings from the output button", async ({ app, mock }) => {
  const projectButton = app.getByRole("button", { name: "QA beat" });
  const output = app.getByRole("button", { name: /^Settings/ });
  const panel = app.getByRole("dialog", { name: "Settings" });
  await projectButton.press("ArrowUp");
  await app.getByRole("menuitem", { name: "Settings" }).press("Enter");
  await panel.getByRole("button", { name: "Test tone" }).click();
  await expect.poll(async () => (await mock.calls("test_tone")).map(c => c.args.on)).toEqual([true]);
  await output.click();
  await expect(panel).toBeHidden();
  await expect.poll(async () => (await mock.calls("test_tone")).map(c => c.args.on)).toEqual([true, false]);
});

test("Settings remains nonmodal and releases Tab at the end of the panel", async ({ app }) => {
  const panel = app.getByRole("dialog", { name: "Settings" });
  const button = app.getByRole("button", { name: /^Settings/ });
  await button.click();
  const last = panel.getByRole("checkbox", { name: /Stop playback/ });
  await last.focus();
  await expect(last).toBeFocused();
  await app.keyboard.press("Tab");
  await expect(panel).toBeHidden();
  // The next control in the page gets the focus, today the docked Sounds panel's first button.
  await expect.poll(() => button.evaluate(el =>
    !!(el.compareDocumentPosition(document.activeElement!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
});
