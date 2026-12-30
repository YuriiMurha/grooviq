import { clickCell, expect, grid, project, soundsFor, test } from "./fixture";
import { canvas, nextFrame, sessionNotes, settled, twoChannels } from "./rollHelpers";

const beat = twoChannels([]);
beat.channels.push({ id: 3, name: "Hat", color: 2, sample: "/qa/sounds/Hat.wav", volume: 1, pan: 0,
  mute: false, solo: false, sampler: {} });
beat.nextId = 4;
test.use({ seed: { project: beat, files: soundsFor(["Hat"]), audioLog: [] }, reducedMotion: "reduce" });

test("Draw notes opens the empty synth without taking the first step away", async ({ app, mock }) => {
  const draw = app.getByRole("button", { name: "Draw notes for Lead", exact: true });
  const lead = app.getByRole("button", { name: /^Lead Init/ });
  await lead.focus();
  await app.keyboard.press("Tab");
  await expect(draw).toBeFocused();
  await app.keyboard.press("Enter");
  await expect(canvas(app)).toBeVisible();
  await expect(draw).toHaveCount(0);
  await expect(lead).toHaveAttribute("aria-current", "true");
  expect(await sessionNotes(mock)).toEqual([]);
  await app.keyboard.press("F6");
  await expect(canvas(app)).toBeHidden();
  await clickCell(app, 1, 0);
  await expect.poll(() => sessionNotes(mock)).toEqual([[2, 0, 240, 60]]);
  await expect(draw).toBeHidden();
  await app.keyboard.press("ControlOrMeta+z");
  await expect(draw).toBeVisible();
  await draw.click();
  await expect(canvas(app)).toBeVisible();
  expect(await sessionNotes(mock)).toEqual([]);
  expect(await mock.calls("channel_note")).toEqual([]);
});

test("a slim row opens its own sound on release without moving the target on press", async ({ app, mock }) => {
  await app.setViewportSize({ width: 900, height: 560 });
  const bass = app.getByRole("button", { name: /^Bass Init/ });
  const sound = app.getByRole("button", { name: "Edit the Lead synth", exact: true });
  await bass.press("F7");
  await expect(canvas(app)).toBeVisible();
  await app.mouse.move(1, 1);
  await expect(sound).toBeHidden();
  await app.getByRole("group", { name: "Lead", exact: true }).hover();
  await sound.hover();
  await app.mouse.down();
  await nextFrame(app);
  await expect(bass).toHaveAttribute("aria-current", "true");
  await app.mouse.up();
  const dialog = app.getByRole("dialog", { name: "Lead synth" });
  await expect(dialog).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(sound).toBeFocused();
  await expect(app.getByRole("button", { name: /^Lead Init/ })).toHaveAttribute("aria-current", "true");
  expect(await mock.calls("channel_note")).toEqual([]);
});

test("opening sound as Notes moves places the window at the same spot as reopening it", async ({ app }) => {
  await app.setViewportSize({ width: 1280, height: 960 });
  await app.getByRole("button", { name: /^Bass Init/ }).press("F7");
  await settled(app);
  const sound = app.getByRole("button", { name: "Edit the Lead synth" });
  const dialog = app.getByRole("dialog", { name: "Lead synth" });
  await sound.click();
  await expect(dialog).toBeVisible();
  const first = await dialog.boundingBox();
  await app.keyboard.press("Escape");
  await expect(sound).toBeFocused();
  await sound.click();
  await expect(dialog).toBeVisible();
  expect(await dialog.boundingBox()).toEqual(first);
});

test("a control-click on a name never auditions the instrument", async ({ app, mock }) => {
  const bass = app.getByRole("button", { name: /^Bass Init/ });
  await bass.focus();
  for (const name of [/^Lead Init/, /^Hat Hat/]) {
    await app.getByRole("button", { name }).click({ modifiers: ["Control"] });
    await expect(bass).toBeFocused();
    await expect(bass).toHaveAttribute("aria-current", "true");
  }
  expect(await mock.calls("channel_note")).toEqual([]);
  expect(await mock.calls("channel_preview")).toEqual([]);
});

test("the keyboard menu opens the sampler and returns to the row before opening its notes", async ({ app, mock }) => {
  const hat = app.getByRole("button", { name: /^Hat Hat/ });
  const dialog = app.getByRole("dialog", { name: "Hat sampler" });
  await hat.press("Shift+F10");
  await app.keyboard.press("ArrowDown");
  await app.keyboard.press("ArrowDown");
  await expect(app.getByRole("menuitem", { name: "Open sound" })).toBeFocused();
  await app.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(hat).toBeFocused();
  await hat.press("Shift+F10");
  await app.keyboard.press("ArrowDown");
  await app.keyboard.press("Enter");
  await expect(canvas(app)).toBeVisible();
  await expect(hat).toHaveAttribute("aria-current", "true");
  expect(await mock.calls("channel_preview")).toEqual([]);
  expect(await mock.calls("project_edit")).toEqual([]);
  await expect(grid(app)).toBeVisible();
});

test.describe("thin rows below open notes", () => {
  const names = ["Kick", "Rimshot", "Hat", "Clap", "Perc", "Stick", "Bell"];
  test.use({ seed: { project: project(names), files: soundsFor(names), audioLog: [] } });

  test("a right click reaches the original row before focus can move the editor", async ({ app, mock }) => {
    await app.setViewportSize({ width: 900, height: 560 });
    await app.getByRole("button", { name: /^Perc Perc/ }).press("F7");
    await expect(canvas(app)).toBeVisible();
    await settled(app);
    const target = app.getByRole("button", { name: /^Stick Stick/ });
    await target.click({ button: "right" });
    const menu = app.getByRole("menu", { name: "Stick channel" });
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: "Open sound" }).click();
    await expect(app.getByRole("dialog", { name: "Stick sampler" })).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(target).toBeFocused();
    expect(await mock.calls("channel_preview")).toEqual([]);
    expect(await mock.calls("project_edit")).toEqual([]);
  });
});

test.describe("a missing sample routed directly to Master", () => {
  const missing = project(["Rimshot", "Dusty Hat Closed Take 07", "Hi Hat 1", "WWWWWWWW"]);
  missing.channels[0].embedded = false;
  test.use({ seed: { project: missing, audioLog: [] } });

  test("the compact row keeps the name and warning readable and opens the sampler to relink", async ({ app }, info) => {
    const name = app.getByRole("button", { name: /^Rimshot Missing/ });
    const wide = app.getByRole("button", { name: /^WWWWWWWW / }).getByText("WWWWWWWW", { exact: true });
    await expect(wide).toBeVisible();
    await app.evaluate(() => document.fonts.ready.then(() => true));
    await info.attach("rack-names-desktop", { body: await app.screenshot({ scale: "css" }), contentType: "image/png" });
    await app.setViewportSize({ width: 640, height: 400 });
    await expect(name.getByText("Rimshot", { exact: true })).toBeInViewport({ ratio: 0.95 });
    for (const short of ["Rimshot", "Hi Hat 1"]) {
      const title = app.getByRole("group", { name: short, exact: true }).locator(".channel-title");
      expect(await title.evaluate(element => [element, ...element.querySelectorAll("span")]
        .every(part => part.clientWidth > 0 && part.scrollWidth <= part.clientWidth && part.scrollHeight <= part.clientHeight))).toBe(true);
    }
    await expect(name.getByText("Missing sound", { exact: true })).toBeInViewport({ ratio: 0.95 });
    await wide.scrollIntoViewIfNeeded();
    const size = await wide.evaluate(text => ({
      height: text.clientHeight,
      line: Math.ceil(parseFloat(getComputedStyle(text).lineHeight)),
      overflows: text.scrollWidth > text.clientWidth,
    }));
    expect(size.height).toBeLessThanOrEqual(size.line);
    expect(size.overflows).toBe(true);
    await info.attach("rack-names-compact", { body: await app.screenshot({ scale: "css" }), contentType: "image/png" });
    const sound = app.getByRole("button", { name: "Edit the Rimshot sampler" });
    await sound.click();
    await expect(app.getByRole("button", { name: "Relink Rimshot" })).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(sound).toBeFocused();
  });
});
