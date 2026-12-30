import { expect, grid, gridCells, project, soundsFor, test } from "./fixture";

const names = Array.from({ length: 100 }, (_, i) => "Beat " + (i + 1));
test.use({ seed: { project: project(names), files: soundsFor(names), audioLog: [] } });

test("one tooltip follows the pointer, leaves its row clear and yields to menus and paint", async ({ app }) => {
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
  await buttons.first().hover();
  await app.waitForTimeout(650);
  await expect(tip).toHaveCount(0);
  await app.keyboard.press("Escape");
  await expect(buttons.nth(1)).toBeFocused();
  await grid(app).hover({ position: (await gridCells(app))(0, 0) });
  await app.mouse.down();
  await buttons.first().hover();
  await app.waitForTimeout(650);
  await expect(tip).toHaveCount(0);
  await app.mouse.up();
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

test("Add channel keeps a typed prefix through a delayed first open", async ({ startupPage: page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/assets\/MenuPopup-[^/]+\.js$/, async route => { await gate; await route.continue(); });
  await page.goto("/");
  try {
    await page.getByRole("button", { name: "+ Add channel" }).click();
    await page.keyboard.type("dar");
  } finally {
    release();
  }
  await expect(page.getByRole("menuitem", { name: "Dark Pad" })).toBeFocused();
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
