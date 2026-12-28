import type { Locator, Page } from "@playwright/test";
import type { MixerEdit } from "../src/api/mixer";
import { expect, project, soundsFor, test } from "./fixture";
import { installMixerFixture, presets, type FixtureWindow } from "./characterDelayFixture";

async function startDrag(page: Page, knob: Locator) {
  await knob.scrollIntoViewIfNeeded();
  const bounds = await knob.boundingBox();
  if (!bounds) throw new Error("The Mix control needs a rendered box");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 - 30, { steps: 3 });
}

test.use({ seed: { project: project(["Kick"], {}, { bpm: 96 }), files: soundsFor(["Kick"]) }, viewport: { width: 900, height: 720 } });

test("Character Delay previews then commits checked edits and retains its audible Init", async ({ app, mock }) => {
  await installMixerFixture(app, (await mock.view()).generation);
  const writes = async () => (await mock.calls("mixer_edit")).map(({ args }) => JSON.parse(String(args.requestJson)).edit as MixerEdit);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Character Delay", exact: true }).first();
  await open.press("Enter");
  const editor = inspector.getByRole("region", { name: "Character Delay", exact: true });
  const mix = editor.getByRole("slider", { name: "Mix", exact: true });
  await expect(mix).toHaveAttribute("aria-valuetext", "25%");
  await expect(editor.getByText("312.5 ms per repeat", { exact: true })).toBeVisible();
  await startDrag(app, mix);
  await expect.poll(async () => Number(await mix.getAttribute("aria-valuenow"))).toBeGreaterThan(0.25);
  expect(await writes()).toEqual([]);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(mix).toHaveAttribute("aria-valuenow", "0.25");
  expect(await writes()).toEqual([]);

  const preset = editor.getByRole("button", { name: /^Preset:/ });
  await preset.press("Enter");
  await editor.getByRole("option", { name: "Soft Spools", exact: true }).click();
  const tape = editor.getByRole("radio", { name: "Tape", exact: true });
  await expect(tape).toBeChecked();
  await expect(preset).toBeFocused();
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  expect(await writes()).toEqual([{ kind: "applyPreset", track: 0, insert: 1, preset: "Soft Spools" }]);

  await mix.press("End");
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  expect((await writes()).at(-1)).toMatchObject({
    kind: "setInsert", track: 0, insert: 1,
    params: presets["Soft Spools"].map((value, index) => index === 7 ? 1 : Math.fround(value)),
  });
  await app.evaluate(() => (window as unknown as FixtureWindow).characterDelayFixture.refuseNext());
  await mix.press("Home");
  await expect(inspector.getByText("Fixture refused the insert change.", { exact: true })).toBeVisible();
  await expect(mix).toHaveAttribute("aria-valuenow", "1");
  await expect(mix).not.toHaveAttribute("aria-disabled", "true");
  await editor.getByRole("button", { name: "Reset", exact: true }).press("Enter");
  await expect(mix).toHaveAttribute("aria-valuenow", "0.25");
  await expect(preset).toHaveAccessibleName("Preset: Init");
  await mix.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(open).toBeFocused();
});

test("Character Delay releases an old meter lease while the next editor paints its own peaks", async ({ app, mock }, info) => {
  await installMixerFixture(app, (await mock.view()).generation);
  const action = (name: "holdMeter" | "releaseMeter") =>
    app.evaluate(name => (window as unknown as FixtureWindow).characterDelayFixture[name](), name);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  const open = inspector.getByRole("button", { name: "Open Character Delay", exact: true });
  const edit = inspector.getByRole("region", { name: "Character Delay", exact: true });
  const input = edit.getByRole("meter", { name: "Input peak" });
  const output = edit.getByRole("meter", { name: "Output peak" });
  await open.nth(0).press("Enter");
  await expect(input).toHaveAttribute("aria-valuetext", "-6 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-12 dB");
  const reads = () => mock.calls("mixer_insert_meter");
  const first = (await reads()).find(({ args }) => args.active === true && args.insert === 1)?.args;
  expect(first).toHaveProperty("lease");
  await action("holdMeter");
  await expect.poll(() => app.evaluate(() => (window as unknown as FixtureWindow).characterDelayFixture.meterHeld)).toBe(true);
  await inspector.getByRole("button", { name: "Close insert editor" }).click();
  await open.nth(1).press("Enter");
  await expect(input).toHaveAttribute("aria-valuetext", "-20 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");
  await action("releaseMeter");
  await expect.poll(async () => (await reads()).some(({ args }) =>
    args.active === false && args.insert === 1 && args.lease === first?.lease,
  )).toBe(true);
  await expect(input).toHaveAttribute("aria-valuetext", "-20 dB");
  await expect(output).toHaveAttribute("aria-valuetext", "-40 dB");
  await app.evaluate(async () => { await document.fonts.ready; });
  const overlap = await edit.locator(".character-delay__axis").evaluateAll(axes =>
    axes.some(axis => {
      const labels = Array.from(axis.children).filter(label => label.getClientRects().length > 0);
      return labels.slice(1).some((label, index) =>
        label.getBoundingClientRect().left < labels[index].getBoundingClientRect().right,
      );
    }),
  );
  expect(overlap).toBe(false);
  const plot = edit.getByRole("figure", { name: "Echo timeline" });
  await expect(plot).toBeVisible();
  // Keep the compact width while giving the scrolling Mixer enough height to capture the plot and meters.
  await app.setViewportSize({ width: 900, height: 1000 });
  const audioNotice = app.locator(".toast").filter({ hasText: "no audio device" });
  if (await audioNotice.isVisible()) await audioNotice.getByRole("button", { name: "Dismiss" }).click();
  await edit.locator(".insert-editor-display").screenshot({ path: info.outputPath("character-delay-mixer.png"), scale: "css" });
});
