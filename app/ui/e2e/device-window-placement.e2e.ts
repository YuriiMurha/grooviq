import type { Locator, Page } from "@playwright/test";
import { expect, presetValues, project, soundsFor, test, workspaceReady } from "./fixture";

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
test.use({ seed: { project: demo, files: soundsFor(["Kick"]) }, viewport: { width: 900, height: 560 }, reducedMotion: "reduce" });

async function expectAboveHintBar(app: Page, dialog: Locator) {
  const hintBar = app.locator(".hintbar");
  await expect(hintBar).toBeVisible();
  await expect.poll(async () => {
    const [editor, hint] = await Promise.all([dialog.boundingBox(), hintBar.boundingBox()]);
    if (!editor || !hint) throw new Error("Both editor and hint bar must have visible bounds");
    return editor.y + editor.height - hint.y;
  }, { message: "The editor ends above the hint bar" }).toBeLessThanOrEqual(0);
}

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
      const covered = await bars.evaluateAll((elements) => {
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
      await info.attach(`${count}-device-editors`, { body: await app.screenshot({ animations: "disabled", scale: "css" }), contentType: "image/png" });
      expect(covered, `Editors without a reachable drag handle among ${count} open`).toEqual([]);
    }
  });
}
