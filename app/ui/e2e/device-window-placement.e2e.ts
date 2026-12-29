import type { Locator, Page, TestInfo } from "@playwright/test";
import { clickCell, expect, presetValues, project, soundsFor, test, workspaceReady } from "./fixture";

const demo = project(["Kick"]);
demo.channels.push({
  id: 2, name: "Bass", color: 1, sample: null, volume: 1, pan: 0,
  mute: false, solo: false, sampler: {}, kind: "synth",
  synth: presetValues("808 Glide"), preset: "808 Glide",
}, {
  id: 3, name: "Lead", color: 2, sample: null, volume: 1, pan: 0,
  mute: false, solo: false, sampler: {}, kind: "synth",
  synth: presetValues("Trap Lead"), preset: "Trap Lead",
}, {
  id: 4, name: "Pad", color: 3, sample: null, volume: 1, pan: 0,
  mute: false, solo: false, sampler: {}, kind: "synth",
  synth: presetValues("Reese"), preset: "Reese",
});
demo.nextId = 5;
test.use({ seed: { project: demo, files: soundsFor(["Kick"]), audioLog: [] }, viewport: { width: 900, height: 560 }, reducedMotion: "reduce" });

async function expectAboveHintBar(app: Page, dialog: Locator) {
  const hintBar = app.locator(".hintbar");
  await expect(hintBar).toBeVisible();
  await expect.poll(async () => {
    const [editor, hint] = await Promise.all([dialog.boundingBox(), hintBar.boundingBox()]);
    if (!editor || !hint) throw new Error("Both editor and hint bar must have visible bounds");
    return editor.y + editor.height - hint.y;
  }, { message: "The editor ends above the hint bar" }).toBeLessThanOrEqual(0);
}

function coveredTitleBars(bars: Locator) {
  return bars.evaluateAll((elements) => {
    const hasDragTarget = (bar: Element) => {
      const rect = bar.getBoundingClientRect();
      const canGrab = (x: number, y: number) => {
        const hit = document.elementFromPoint(x, y);
        return bar.contains(hit) && !hit?.closest("button, [role='slider'], [role='radiogroup']");
      };
      // Require an area rather than a single exposed pixel. The title controls are not drag handles.
      const probeWidth = 5; // Distance between the first and last sampled pixel centres.
      const probeHeight = 2;
      for (let y = rect.top + 0.5; y + probeHeight < rect.bottom; y += 3) {
        for (let x = rect.left + 0.5; x + probeWidth < rect.right; x += 3) {
          if (canGrab(x, y) && canGrab(x + probeWidth, y) &&
              canGrab(x, y + probeHeight) && canGrab(x + probeWidth, y + probeHeight)) return true;
        }
      }
      return false;
    };
    return elements.filter((bar) => !hasDragTarget(bar)).map((bar) => bar.closest("[role=dialog]")?.getAttribute("aria-label"));
  });
}

function openerFor(app: Page, name: string) {
  return app.getByRole("button", { name: `Edit the ${name}`, exact: true });
}

function dialogFor(app: Page, name: string) {
  return app.getByRole("dialog", { name, exact: true });
}

async function openEditor(app: Page, name: string) {
  // Activate the real rack button even when an existing editor covers it.
  await openerFor(app, name).evaluate((button: HTMLButtonElement) => button.click());
  const dialog = dialogFor(app, name);
  await expect(dialog).toBeVisible();
  return dialog;
}

async function expectReachableEditors(app: Page, ...names: string[]) {
  const editors = app.locator("[data-device-window]");
  await expect(editors).toHaveCount(names.length);
  for (const name of names) {
    const dialog = dialogFor(app, name);
    await expect(dialog).toBeVisible();
    await expectAboveHintBar(app, dialog);
  }
  expect(await coveredTitleBars(editors.locator(".device-bar")), "Editors without a reachable drag handle").toEqual([]);
}

async function capturePlacement(app: Page, info: TestInfo, scenario: string) {
  await info.attach(scenario, { body: await app.screenshot({ animations: "disabled", scale: "css" }), contentType: "image/png" });
  const editors = await app.locator("[data-device-window]").evaluateAll((dialogs) => dialogs.map((dialog) => {
    const { x, y, width, height } = dialog.getBoundingClientRect();
    return { name: dialog.getAttribute("aria-label"), x, y, width, height };
  }));
  const theme = await app.locator("html").getAttribute("data-theme");
  await info.attach(`${scenario}-geometry`, {
    body: JSON.stringify({ browser: info.project.name, viewport: app.viewportSize(), theme, editors }, null, 2),
    contentType: "application/json",
  });
}

test("opening a sampler leaves the source row playable", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  await workspaceReady(app);
  await openerFor(app, "Kick sampler").click();
  const kick = dialogFor(app, "Kick sampler");
  await expect(kick).toBeVisible();
  await expectAboveHintBar(app, kick);
  await app.screenshot({ path: info.outputPath("first.png"), animations: "disabled" });

  const row = app.getByRole("group", { name: "Kick", exact: true });
  const [rack, editor, toolbar, hint] = await Promise.all([
    row.boundingBox(), kick.boundingBox(), app.locator(".toolbar").boundingBox(), app.locator(".hintbar").boundingBox(),
  ]);
  if (!rack || !editor || !toolbar || !hint) throw new Error("Expected the row, editor and both bars");
  // The first row clears the centred editor by 4 px in this viewport.
  expect(editor.y).toBeGreaterThanOrEqual(rack.y + rack.height);
  expect(editor.y - (toolbar.y + toolbar.height)).toBe(hint.y - (editor.y + editor.height));
  await clickCell(app, 0, 3);
  await expect.poll(async () => (await mock.view()).pattern.cells["1"][3]).toBe(0.8);
  expect(await kick.boundingBox()).toEqual(editor);

  await kick.getByRole("button", { name: "Close the Kick sampler" }).click();
  await openerFor(app, "Pad synth").click();
  const pad = dialogFor(app, "Pad synth");
  await expect(pad).toBeVisible();
  await expectAboveHintBar(app, pad);
  const fourth = app.getByRole("group", { name: "Pad", exact: true });
  const [last, synth] = await Promise.all([fourth.boundingBox(), pad.boundingBox()]);
  if (!last || !synth) throw new Error("The fourth row and synth must be visible");
  expect(synth.y).toBeGreaterThanOrEqual(Math.min(last.y + last.height, hint.y - synth.height));
  await app.screenshot({ path: info.outputPath("fourth.png"), animations: "disabled" });
});

test("closing the first editor leaves room to open another without moving the survivor", async ({ app }, info) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  await workspaceReady(app);
  const kick = await openEditor(app, "Kick sampler");
  const bass = await openEditor(app, "Bass synth");
  const survivor = await bass.boundingBox();
  expect(survivor).not.toBeNull();

  const closeKick = kick.getByRole("button", { name: "Close the Kick sampler", exact: true });
  await closeKick.focus();
  await expect(closeKick).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(kick).toHaveCount(0);
  await expect(openerFor(app, "Kick sampler")).toBeFocused();
  const lead = await openEditor(app, "Lead synth");

  await capturePlacement(app, info, "close-reopen-1280x800");
  expect(await bass.boundingBox()).toEqual(survivor);
  await expectReachableEditors(app, "Bass synth", "Lead synth");

  const leadBounds = await lead.boundingBox();
  await openerFor(app, "Bass synth").evaluate((button: HTMLButtonElement) => button.click());
  expect(await bass.boundingBox()).toEqual(survivor);
  expect(await lead.boundingBox()).toEqual(leadBounds);
  await expectReachableEditors(app, "Bass synth", "Lead synth");
});

test("resizing three editors keeps each title bar reachable", async ({ app }, info) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  await workspaceReady(app);
  await openEditor(app, "Kick sampler");
  await openEditor(app, "Bass synth");
  await openEditor(app, "Lead synth");
  for (const name of ["Kick sampler", "Bass synth", "Lead synth"]) {
    await openEditor(app, name);
    await expectReachableEditors(app, "Kick sampler", "Bass synth", "Lead synth");
  }

  await app.setViewportSize({ width: 900, height: 560 });
  await expectAboveHintBar(app, dialogFor(app, "Lead synth"));
  await capturePlacement(app, info, "resize-900x560");
  await expectReachableEditors(app, "Kick sampler", "Bass synth", "Lead synth");

  const bass = dialogFor(app, "Bass synth");
  const lead = dialogFor(app, "Lead synth");
  const [bassBounds, leadBounds] = await Promise.all([bass.boundingBox(), lead.boundingBox()]);
  await app.setViewportSize({ width: 1280, height: 800 });
  await expectReachableEditors(app, "Kick sampler", "Bass synth", "Lead synth");
  await app.setViewportSize({ width: 900, height: 560 });
  await expectReachableEditors(app, "Kick sampler", "Bass synth", "Lead synth");
  expect(await bass.boundingBox()).toEqual(bassBounds);
  expect(await lead.boundingBox()).toEqual(leadBounds);

  const kick = dialogFor(app, "Kick sampler");
  await kick.getByRole("button", { name: "Close the Kick sampler", exact: true }).focus();
  await app.keyboard.press("Escape");
  await expect(kick).toHaveCount(0);
  await openEditor(app, "Pad synth");
  await expectReachableEditors(app, "Bass synth", "Lead synth", "Pad synth");
  expect(await bass.boundingBox()).toEqual(bassBounds);
  expect(await lead.boundingBox()).toEqual(leadBounds);
});

test("dragging permits overlap and a resize cancels the captured drag", async ({ app }) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  await workspaceReady(app);
  const kick = await openEditor(app, "Kick sampler");
  const bass = await openEditor(app, "Bass synth");
  const target = await kick.boundingBox();
  const start = await bass.boundingBox();
  const title = await bass.locator(".device-title").boundingBox();
  if (!target || !start || !title) throw new Error("Both editors and the drag handle must be visible");
  const x = title.x + title.width / 2;
  const y = title.y + title.height / 2;
  await app.mouse.move(x, y);
  await app.mouse.down();
  try {
    await app.mouse.move(x + target.x - start.x, y + target.y - start.y);
    await expect.poll(() => bass.boundingBox()).toEqual(target);
    expect(await kick.boundingBox()).toEqual(target);

    await app.setViewportSize({ width: 900, height: 560 });
    await expectReachableEditors(app, "Kick sampler", "Bass synth");
    const resized = await bass.boundingBox();
    await app.mouse.move(x + 150, y + 100);
    expect(await bass.boundingBox()).toEqual(resized);
  } finally {
    await app.mouse.up();
  }
});

test("the transport stays reachable above the editor after opening, dragging and resizing", async ({ app }) => {
  const editor = await openEditor(app, "Bass synth");
  const play = app.getByRole("button", { name: "Play", exact: true });
  const stop = app.getByRole("button", { name: "Stop", exact: true });
  const check = async () => {
    await play.click({ trial: true });
    await stop.click({ trial: true });
    await expectAboveHintBar(app, editor);
  };
  await check();
  const title = (await editor.locator(".device-title").boundingBox())!;
  await app.mouse.move(title.x + title.width / 2, title.y + title.height / 2);
  await app.mouse.down();
  await app.mouse.move(title.x, 0);
  await app.mouse.up();
  await check();
  for (const [width, height] of [[1280, 800], [640, 400], [900, 560]]) {
    await app.setViewportSize({ width, height });
    await check();
  }
});

test("a_second_device_opens_fully_inside_the_compact_viewport", async ({ app }, info) => {
  await workspaceReady(app);
  await app.getByRole("button", { name: "Edit the Bass synth", exact: true }).click();
  const synth = app.getByRole("dialog", { name: "Bass synth", exact: true });
  await expect(synth).toBeVisible();
  await expectAboveHintBar(app, synth);
  const title = synth.locator(".device-title");
  const titleBounds = await title.boundingBox();
  if (!titleBounds) throw new Error("The real synth title is required for window dragging");
  await app.mouse.move(titleBounds.x + titleBounds.width / 2, titleBounds.y + titleBounds.height / 2);
  await app.mouse.down();
  try {
    await app.mouse.move(876, titleBounds.y + titleBounds.height / 2, { steps: 8 });
  } finally {
    await app.mouse.up();
  }
  // Manual dragging may park a window offscreen while its title stays reachable.
  const parkedTitle = await title.boundingBox();
  if (!parkedTitle) throw new Error("The parked synth must remain reachable");
  expect(parkedTitle.x).toBeGreaterThan(titleBounds.x);
  expect(parkedTitle.x + parkedTitle.width).toBeLessThanOrEqual(900);

  await app.getByRole("button", { name: "Edit the Kick sampler", exact: true }).click();
  const sampler = app.getByRole("dialog", { name: "Kick sampler", exact: true });
  await expect(sampler).toBeVisible();
  await expect(app.locator(".device-window")).toHaveCount(2);
  const bounds = await sampler.boundingBox();
  if (!bounds) throw new Error("The newly opened sampler must have actual visible bounds");
  await info.attach("new-device-before-bounds", { body: await app.screenshot({ animations: "disabled", scale: "css" }), contentType: "image/png" });
  expect(bounds.width).toBeGreaterThan(0);
  expect(bounds.height).toBeGreaterThan(0);
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(900);
  await expectAboveHintBar(app, sampler);
});

test("an editor stays above the hint bar when resized to the minimum", async ({ app }) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  await app.getByRole("button", { name: "Edit the Bass synth", exact: true }).click();
  const synth = app.getByRole("dialog", { name: "Bass synth", exact: true });
  await expect(synth).toBeVisible();
  await app.setViewportSize({ width: 900, height: 560 });
  await expectAboveHintBar(app, synth);
});

for (const width of [900, 960]) {
  test(`three and four cascaded device editors retain draggable title bars at ${width}×560`, async ({ app }, info) => {
    await app.setViewportSize({ width, height: 560 });
    await workspaceReady(app);
    const windows = app.locator(".device-window");
    for (const [index, name] of ["Kick sampler", "Bass synth", "Lead synth", "Pad synth"].entries()) {
      const opener = app.getByRole("button", { name: `Edit the ${name}`, exact: true });
      // The editors cover the rack at this size. Activate the real rack button without moving a window.
      await opener.evaluate((button: HTMLButtonElement) => button.click());
      const dialog = app.getByRole("dialog", { name, exact: true });
      await expect(dialog).toBeVisible();
      await expectAboveHintBar(app, dialog);
      if (index < 2) continue;

      const count = index + 1;
      await expect(windows).toHaveCount(count);
      const bars = windows.locator(".device-bar");
      await expect(bars).toHaveCount(count);
      const covered = await coveredTitleBars(bars);
      await info.attach(`${count}-device-editors`, { body: await app.screenshot({ animations: "disabled", scale: "css" }), contentType: "image/png" });
      expect(covered, `Editors without a reachable drag handle among ${count} open`).toEqual([]);
    }
  });
}
