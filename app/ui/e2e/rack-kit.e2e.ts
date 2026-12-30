import type { Page } from "@playwright/test";
import { nextFrame } from "./rollHelpers";
import { openLibrary, type Host } from "./soundLibrary";
import { expect, presetValues, project, soundsFor, test } from "./fixture";

const names = Array.from({ length: 100 }, (_, i) => "Beat " + (i + 1));
test.use({ seed: { project: project(names), files: soundsFor(names), audioLog: [] } });

test("one tooltip follows the pointer, leaves its row clear and yields to an open menu", async ({ app }) => {
  await app.clock.install();
  const buttons = app.locator(".channel-name");
  await buttons.first().hover();
  const tip = app.getByRole("tooltip");
  await expect(tip).toContainText("Beat 1");
  await buttons.nth(1).hover();
  await expect(tip).toContainText("Beat 2");
  const row = (await app.getByRole("group", { name: "Beat 2", exact: true }).boundingBox())!;
  const box = (await tip.boundingBox())!;
  expect(box.y + box.height <= row.y || box.y >= row.y + row.height).toBe(true);
  await buttons.nth(1).click({ button: "right" });
  await expect(tip).toHaveCount(0);
  await expect(app.getByRole("menuitem").first()).toBeFocused();
  // Leave the opener before Escape uncovers it under the real pointer.
  await app.mouse.move(1, 1);
  await buttons.first().dispatchEvent("pointerover", { buttons: 0, pointerType: "mouse" });
  await app.clock.runFor(550);
  await expect(tip).toHaveCount(0);
  await app.keyboard.press("Escape");
  await expect(buttons.nth(1)).toBeFocused();
});

test("the tooltip yields to a held button", async ({ app }) => {
  await app.clock.install();
  const buttons = app.locator(".channel-name");
  const tip = app.getByRole("tooltip");
  await buttons.nth(1).hover();
  await expect(tip).toContainText("Beat 2");
  await app.mouse.move(1, 1);
  await expect(tip).toHaveCount(0);
  await buttons.first().dispatchEvent("pointerover", { buttons: 1, pointerType: "mouse" });
  await app.clock.runFor(550);
  await expect(tip).toHaveCount(0);
});

test("the row button opens its own menu and a changed rack retires its target", async ({ app, mock }) => {
  const menu = app.getByRole("menu");
  const second = app.getByRole("button", { name: "Channel menu for Beat 2", exact: true });
  await app.locator(".channel-name").first().focus();
  await second.click();
  await expect(menu).toHaveAccessibleName("Beat 2 channel");
  await app.keyboard.press("Escape");
  await expect(second).toBeFocused();
  await second.press("Shift+F10");
  await expect(menu).toHaveAccessibleName("Beat 2 channel");
  await mock.eval("m => { const c = m.state.project.channels; [c[0], c[1]] = [c[1], c[0]]; }");
  await mock.emit("notes-changed", (await mock.view()).notesRevision + 1);
  await expect(app.locator(".channel-name").first()).toHaveAccessibleName(/^Beat 2 /);
  await expect(menu).toHaveCount(0);
  await second.click();
  await expect(menu).toHaveAccessibleName("Beat 2 channel");
  await mock.eval("m => { m.state.project.channels.shift(); }");
  await mock.emit("notes-changed", (await mock.view()).notesRevision + 1);
  await expect(second).toHaveCount(0);
  await expect(menu).toHaveCount(0);
  expect(await mock.calls("channel_duplicate")).toHaveLength(0);
  expect(await mock.calls("channel_preview")).toHaveLength(0);
});

test("typing a preset after opening Add channel selects it without playing a note", async ({ app, mock }) => {
  await app.getByRole("button", { name: "+ Add channel" }).click();
  await app.keyboard.type("dar");
  await expect(app.getByRole("menuitem", { name: "Dark Pad" })).toBeFocused();
  await app.keyboard.press("Enter");
  await expect(app.getByRole("button", { name: /^Dark Pad Dark Pad/ })).toBeVisible();
  expect(await mock.calls("channel_note")).toHaveLength(0);
});

async function delayMenu(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/assets\/MenuPopup-[^/]+\.js$/, async route => { await gate; await route.continue(); });
  await page.goto("/");
  return release;
}

test("Add channel continues a prefix when the menu takes focus between letters", async ({ startupPage: page }) => {
  const release = await delayMenu(page);
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  try {
    await page.getByRole("button", { name: "+ Add channel" }).click();
    await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
    await page.keyboard.type("da");
  } finally {
    release();
  }
  const pad = page.getByRole("menuitem", { name: "Dark Pad" });
  await expect(pad).toBeFocused();
  await page.clock.runFor(50);
  await page.keyboard.press("r");
  await page.clock.runFor(50);
  await expect(pad).toBeFocused();
});

test("a delayed channel menu runs the second action once before loading", async ({ startupPage: page }) => {
  const release = await delayMenu(page);
  const grid = page.getByRole("group", { name: "Piano roll note grid" });
  try {
    await page.locator(".channel-name").first().press("Shift+F10");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(grid).toBeFocused();
  } finally {
    const response = page.waitForResponse(/\/assets\/MenuPopup-/);
    release();
    await (await response).finished();
  }
  await nextFrame(page);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(grid).toBeFocused();
  await expect(page.locator(".channel-name")).toHaveCount(names.length);
});

test("Tab returns to the context opener and right clicks stay in the menu", async ({ app }) => {
  const name = app.locator(".channel-name").first();
  await name.click({ button: "right" });
  const first = app.getByRole("menuitem").first();
  await expect(first).toBeFocused();
  await expect(app.getByRole("button", { name: "Channel menu for Beat 1", exact: true })).toHaveAttribute("aria-expanded", "false");
  expect(await first.evaluate(el => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })))).toBe(false);
  await app.keyboard.press("Tab");
  await expect(app.getByRole("menu")).toHaveCount(0);
  await expect(name).toBeFocused();
});

test.describe("waiting sound", () => {
  const song = project(["Kick", "Bass"]);
  Object.assign(song.channels[1], { kind: "synth", sample: null, preset: "Init", synth: presetValues("Init") });
  test.use({ seed: { project: song, files: soundsFor(["Kick", "Bell", "Rim"]) } });
  test.beforeEach(async ({ app }) => {
    await openLibrary(app);
    await app.getByRole("option", { name: /Bell/ }).click();
    await expect(app.getByRole("button", { name: "Put Bell back" })).toBeVisible();
  });

  test("only the sampler offers a swap", async ({ app }) => {
    const swap = app.getByRole("menuitem", { name: "Use waiting sound" });
    await app.getByRole("button", { name: /^Bass Init/ }).press("Shift+F10");
    await expect(app.getByRole("menu", { name: "Bass channel" })).toBeVisible();
    await expect(swap).toHaveCount(0);
    await app.keyboard.press("Tab");
    await app.getByRole("button", { name: /^Kick Kick/ }).press("Shift+F10");
    await expect(swap).toBeVisible();
  });

  test("replacing the waiting sound retires an open swap without placing it", async ({ app }) => {
    await app.getByRole("button", { name: /^Kick Kick/ }).press("Shift+F10");
    await expect(app.getByRole("menuitem", { name: "Use waiting sound" })).toBeVisible();
    // Update the selection without a pointer press or focus change dismissing the menu.
    await app.getByRole("listbox", { name: "Sounds" }).dispatchEvent("keydown", { key: "ArrowDown" });
    await expect(app.getByRole("button", { name: "Put Rim back" })).toBeVisible();
    await expect(app.getByRole("menu")).toHaveCount(0);
    expect(await app.evaluate(() => (window as unknown as Host).probe.preparing)).toBe(false);
  });
});

test("pressing the same row button again dismisses the menu", async ({ app }) => {
  const button = app.getByRole("button", { name: "Channel menu for Beat 2", exact: true });
  await button.click();
  await expect(app.getByRole("menuitem").first()).toBeFocused();
  await button.click();
  await expect(app.getByRole("menu")).toHaveCount(0);
});

test("using Add channel by pointer and keyboard leaves a long rack in place", async ({ app }) => {
  const panel = app.locator(".panel-rack");
  const button = app.getByRole("button", { name: "+ Add channel" });
  const trigger = (await button.boundingBox())!;
  const top = () => panel.evaluate(node => node.scrollTop);
  const before = await top();
  await app.mouse.click(trigger.x + 14, trigger.y + 12);
  await expect(app.getByRole("menuitem").first()).toBeFocused();
  expect(await top()).toBe(before);
  await app.keyboard.press("End");
  await expect(app.getByRole("menuitem").last()).toBeFocused();
  expect(await top()).toBe(before);
  await app.keyboard.press("Escape");
  await expect(button).toBeFocused();
  expect(await top()).toBe(before);
});
