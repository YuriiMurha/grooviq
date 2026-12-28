import type { Locator, Page } from "@playwright/test";
import { expect, presetValues, project, soundsFor, test } from "./fixture";

const beat = project(["Kick"]);
beat.channels.push({
  id: 2, name: "Bass", color: 2, sample: null, volume: 1, pan: 0, mute: false,
  solo: false, sampler: {}, kind: "synth", synth: presetValues("808 Glide"), preset: "808 Glide",
});
beat.nextId = 3;
test.use({ seed: { project: beat, files: soundsFor(["Kick"]) } });

async function drag(page: Page, target: Locator, dx: number, dy: number) {
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 6 });
}

test("tempo previews are transient and each completed gesture has one inverse", async ({ app, mock }) => {
  const field = app.getByRole("textbox", { name: "BPM", exact: true });
  const stored = async () => (await mock.view()).bpm;
  const heard = () => mock.eval<number>("m => m.state.liveTempo ?? m.view().bpm");
  for (const escape of [true, false]) {
    await drag(app, field, 0, 40);
    await expect.poll(heard).toBe(110);
    expect(await stored()).toBe(120);
    if (escape) await app.keyboard.press("Escape");
    else await app.evaluate(() => window.dispatchEvent(new Event("blur")));
    await app.mouse.up();
    await expect.poll(heard).toBe(120);
    expect(await stored()).toBe(120);
  }
  await drag(app, field, 0, 40);
  await app.mouse.up();
  await expect.poll(stored).toBe(110);
  await field.hover();
  await app.mouse.wheel(0, -80);
  await app.mouse.wheel(0, -80);
  await expect.poll(stored).toBe(114);
  for (const bpm of [110, 120]) {
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(stored).toBe(bpm);
    await expect.poll(heard).toBe(bpm);
  }
});

test("dragging both filter axes produces one reversible change", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Edit the Bass synth" }).click();
  const values = () => mock.eval<number[]>("m => { const p = m.view().channels[1].synth; return [p.filter_cutoff, p.filter_res]; }");
  const original = await values();
  await drag(app, app.getByRole("dialog", { name: "Bass synth" }).locator(".filter-display"), 40, -30);
  expect(await values()).toEqual(original);
  await app.mouse.up();
  await expect.poll(async () => (await values()).every((v, i) => v > original[i])).toBe(true);
  const moved = await values();
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(values).toEqual(original);
  await app.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(values).toEqual(moved);
});

for (const target of ["volume", "filter", "marker"] as const) {
  test(`holding PageUp on the ${target} commits once on release`, async ({ app, mock }) => {
    if (target !== "volume") {
      await app.getByRole("button", { name: target === "filter" ? "Edit the Bass synth" : "Edit the Kick sampler" }).click();
    }
    const slider = target === "filter"
      ? app.getByRole("dialog", { name: "Bass synth" }).locator('[data-param="filter_cutoff"]')
      : app.getByRole("slider", { name: target === "volume" ? "Kick volume" : "Kick region start", exact: true });
    const read = () => mock.eval<number>(target === "filter" ? "m => m.view().channels[1].synth.filter_cutoff"
      : target === "volume" ? "m => m.view().channels[0].volume" : "m => m.view().channels[0].sampler.start");
    const start = await read();
    await slider.focus();
    for (let i = 0; i < 3; i++) await app.keyboard.down("PageUp");
    expect(await read()).toBe(start);
    await app.keyboard.up("PageUp");
    await expect.poll(read).toBeGreaterThan(start);
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(read).toBe(start);
  });
}
