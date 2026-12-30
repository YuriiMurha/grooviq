import type { Locator, Page } from "@playwright/test";
import { expect, project, soundsFor, test } from "./fixture";

const beat = project(["Kick"], { 1: [0] });
const seed = { project: beat, files: soundsFor(["Kick"]), audioLog: [] };
test.use({ seed: { ...seed, holdExport: true, exportMs: 100 } });

// A correct focus destination alone passes by accident on systems where Tab includes buttons.
async function tab(page: Page, destination: Locator, backwards = false) {
  const last = await page.evaluateHandle(() => {
    let press: KeyboardEvent | undefined;
    function observe(event: KeyboardEvent) {
      if (event.key !== "Tab") return;
      press = event;
      window.removeEventListener("keydown", observe, true);
    }
    window.addEventListener("keydown", observe, true);
    return () => press?.defaultPrevented;
  });
  await page.keyboard.press(backwards ? "Shift+Tab" : "Tab");
  expect(await last.evaluate(prevented => prevented())).toBe(true);
  await last.dispose();
  await expect(destination).toBeFocused();
}

async function cycle(page: Page, first: Locator, ...rest: Locator[]) {
  await expect(first).toBeFocused();
  for (const target of [...rest, first]) await tab(page, target);
  for (const target of [...rest.reverse(), first]) await tab(page, target, true);
}

const button = (root: Locator, name: string) => root.getByRole("button", { name, exact: true });

test("Save changes visits every answer, keeps note keys silent and lets Space choose Cancel", async ({ app, mock }, info) => {
  await app.getByRole("button", { name: "Typing keyboard" }).click();
  await app.getByRole("button", { name: "Mute Kick" }).click();
  await expect.poll(async () => (await mock.view()).dirty).toBe(true);
  await mock.eval("m => m.requestClose()");
  const dialog = app.getByRole("dialog", { name: "Save changes?" });
  const save = button(dialog, "Save"), cancel = button(dialog, "Cancel");
  await cycle(app, save, button(dialog, "Don't save"), cancel);
  await app.screenshot({ path: info.outputPath("save-1280.png"), scale: "css" });
  await app.setViewportSize({ width: 450, height: 280 });
  await tab(app, cancel, true);
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await app.screenshot({ path: info.outputPath("save-450.png"), scale: "css" });
  await app.keyboard.press("z");
  await app.keyboard.press("Space");
  await expect(dialog).toBeHidden();
  expect(await mock.calls("channel_note")).toHaveLength(0);
  expect(await mock.calls("transport_play")).toHaveLength(0);
  expect(await mock.eval("m => m.state.exitCount")).toBe(0);
});

test("only the top dialog handles Tab, even after focus falls back to the page", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Mute Kick" }).click();
  await expect.poll(async () => (await mock.view()).dirty).toBe(true);
  await app.keyboard.press("ControlOrMeta+r");
  const start = button(app.getByRole("dialog", { name: "Export WAV" }), "Export…");
  await expect(start).toBeFocused();
  await mock.eval("m => m.requestClose()");
  const question = app.getByRole("dialog", { name: "Save changes?" });
  const save = button(question, "Save"), cancel = button(question, "Cancel");
  await cycle(app, save, button(question, "Don't save"), cancel);
  for (const backwards of [false, true]) {
    await app.evaluate(() => (document.activeElement as HTMLElement).blur());
    await expect(app.locator("body")).toBeFocused();
    await tab(app, backwards ? cancel : save, backwards);
  }
  await app.keyboard.press("Escape");
  await expect(start).toBeFocused();
});

test("Export cycles through checked radio stops, progress and completion", async ({ app, mock }) => {
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  const start = button(dialog, "Export…");
  const loops = dialog.getByRole("spinbutton", { name: "Loops" });
  const options = dialog.getByRole("radio", { checked: true });
  await expect(start).toBeEnabled();
  await cycle(app, start, button(dialog, "Close"), options.first(), options.last(), loops);
  await dialog.getByLabel("32-bit float", { exact: true }).check();
  await dialog.getByLabel("96 kHz", { exact: true }).check();
  await start.focus();
  await cycle(app, start, button(dialog, "Close"), options.first(), options.last(), loops);
  await mock.eval("m => m.queueDialog('/qa/out/keys.wav')");
  await start.press("Enter");
  await expect.poll(async () => Number(await dialog.getByRole("progressbar").getAttribute("aria-valuenow"))).toBeGreaterThan(0);
  await cycle(app, button(dialog, "Cancel export"));
  await app.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await mock.eval("m => m.releaseExport()");
  await cycle(app, button(dialog, "Done"));
});

test.describe("Recovery", () => {
  test.use({ seed: { ...seed, recovery: { savedAt: 1794860000, original: "/qa/projects/Beat.grooviq", project: beat } } });
  test("both questions cycle from the safe answer and Escape returns to Restore", async ({ app }, info) => {
    const dialog = app.getByRole("dialog");
    const restore = button(dialog, "Restore");
    await cycle(app, restore, button(dialog, "Discard…"));
    await restore.evaluate((element: HTMLElement) => element.blur());
    await tab(app, restore);
    await tab(app, button(dialog, "Discard…"));
    await app.keyboard.press("Enter");
    await cycle(app, button(dialog, "Cancel deletion"), button(dialog, "Delete autosave"));
    await app.setViewportSize({ width: 450, height: 280 });
    await expect(button(dialog, "Delete autosave")).toBeInViewport({ ratio: 1 });
    await app.screenshot({ path: info.outputPath("delete-450.png"), scale: "css" });
    await app.keyboard.press("Escape");
    await expect(restore).toBeFocused();
  });
});

test("Settings treats output and appearance as one stop each and reaches the tone button", async ({ app }) => {
  await app.getByRole("button", { name: /^Settings/ }).click();
  const panel = app.getByRole("dialog", { name: "Settings" });
  const output = panel.getByRole("radio", { checked: true, name: /System default/ });
  await expect(output).toBeFocused();
  await tab(app, button(panel, "Close Settings"), true);
  await tab(app, output);
  await tab(app, button(panel, "Test tone"));
  await tab(app, panel.getByRole("radiogroup", { name: "Appearance" }).getByRole("radio", { checked: true }));
  await tab(app, panel.getByRole("checkbox", { name: /Stop playback/ }));
});

test("Tab leaves Settings at both ends", async ({ app }) => {
  const panel = app.getByRole("dialog", { name: "Settings" });
  for (const backwards of [true, false]) {
    await app.getByRole("button", { name: /^Settings/ }).click();
    const edge = backwards ? button(panel, "Close Settings") : panel.getByRole("checkbox", { name: /Stop playback/ });
    await edge.press(backwards ? "Shift+Tab" : "Tab");
    await expect.poll(() => app.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(false);
    if (await panel.isVisible()) await app.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
});

test("Tab from an open note picker continues after it", async ({ app }) => {
  await app.setViewportSize({ width: 900, height: 560 });
  await app.keyboard.press("F7");
  await app.getByRole("button", { name: /^More/ }).click();
  await app.getByRole("menuitem", { name: "Chord", exact: true }).click();
  const dialog = app.getByRole("dialog", { name: "Chord" });
  const chord = dialog.getByRole("button", { name: /^Chord:/ });
  await chord.press("Enter");
  await expect(dialog.getByRole("listbox")).toBeFocused();
  await tab(app, dialog.getByRole("button", { name: /^Inversion:/ }));
  await tab(app, chord, true);
});

test("the Export hint leaves both answers visible in a 450 × 280 window", async ({ app }) => {
  await app.setViewportSize({ width: 450, height: 280 });
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  const start = button(dialog, "Export…");
  await expect(start).toBeEnabled();
  await expect(start).toBeFocused();
  const hint = dialog.locator(".dialog-hint");
  await expect(hint).toBeVisible();
  for (const control of [start, button(dialog, "Close")]) {
    const bounds = (await control.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThanOrEqual((await hint.boundingBox())!.y);
    await expect(control).toBeInViewport({ ratio: 1 });
  }
});

test("Shift+Tab from the first Settings control returns to the button that opened it", async ({ app }) => {
  const projectButton = app.getByRole("button", { name: beat.name });
  const output = app.getByRole("button", { name: /^Settings/ });
  const panel = app.getByRole("dialog", { name: "Settings" });
  for (const opener of [output, projectButton]) {
    if (opener === projectButton) {
      await projectButton.press("ArrowUp");
      await app.getByRole("menuitem", { name: "Settings" }).press("Enter");
    } else await output.click();
    await expect(panel.getByRole("radio", { name: /System default/ })).toBeFocused();
    await tab(app, button(panel, "Close Settings"), true);
    await tab(app, opener, true);
    await expect(panel).toBeHidden();
  }
});

test("Settings stays open below the Save changes prompt", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Mute Kick" }).click();
  await expect.poll(async () => (await mock.view()).dirty).toBe(true);
  const output = app.getByRole("button", { name: /^Settings/ });
  const panel = app.getByRole("dialog", { name: "Settings" });
  const system = panel.getByRole("radio", { name: /System default/ });
  await output.click();
  await expect(system).toBeFocused();
  await mock.eval("m => m.requestClose()");
  const prompt = app.getByRole("dialog", { name: "Save changes?" });
  await expect(prompt).toBeVisible();
  await prompt.getByRole("button", { name: "Cancel" }).click();
  await expect(prompt).toBeHidden();
  await expect(panel).toBeVisible();
  await expect(system).toBeFocused();
});
