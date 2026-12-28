import type { Locator } from "@playwright/test";
import { themes } from "../src/theme/preference";
import { installMixerFixture } from "./characterDelayFixture";
import { expect, presetValues, project, soundsFor, test } from "./fixture";

const beat = project(["Percussion", "Bass"]);
Object.assign(beat.channels[1], {
  kind: "synth", sample: null, synth: presetValues("808 Glide"), preset: "808 Glide",
});
test.use({ seed: { project: beat, files: soundsFor(["Percussion"]) }, reducedMotion: "reduce" });

async function measure(root: Locator, theme: string) {
  return root.evaluate(async (panel, id) => {
    document.documentElement.dataset.theme = id;
    // A cold font request can start after fonts.ready has already resolved.
    const title = panel.querySelector(".insert-editor-heading h2, .device-title") ?? panel;
    const style = getComputedStyle(title);
    await document.fonts.load(`${style.fontWeight} ${style.fontSize} ${style.fontFamily}`, "Bass");
    await new Promise(requestAnimationFrame);
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    const controls = panel.querySelectorAll("button, input, select, summary, [role=slider], [role=switch], [role=radio], [role=img], canvas");
    return [...controls].filter(el => el.getClientRects().length).map(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return {
        label: el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40),
        rect: [x, y, width, height],
      };
    });
  }, theme);
}

async function checkThemes(root: Locator) {
  const [reference, ...others] = themes;
  const baseline = await measure(root, reference.id);
  expect(baseline.length).toBeGreaterThan(0);
  for (const theme of others) {
    const current = await measure(root, theme.id);
    expect(current).toHaveLength(baseline.length);
    const moved = current.flatMap(({ label, rect }, i) => {
      const before = baseline[i];
      if (before.label === label && rect.every((v, j) => Math.abs(v - before.rect[j]) < 0.1)) return [];
      return [{ label, before: before.rect, after: rect }];
    });
    expect.soft(moved, `${reference.name} → ${theme.name}`).toEqual([]);
  }
}

for (const name of ["Bass synth", "Percussion sampler"]) {
  test(`${name} controls stay in place across themes`, async ({ app }) => {
    await app.getByRole("button", { name: `Edit the ${name}` }).click();
    const editor = app.getByRole("dialog", { name });
    await expect(editor.getByRole("img").first()).toBeVisible();
    await checkThemes(editor);
  });
}

test("mixer and delay controls stay in place across themes", async ({ app, mock }) => {
  await installMixerFixture(app, (await mock.view()).generation);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  const inspector = app.getByRole("complementary", { name: "Selected mixer track" });
  await inspector.getByRole("button", { name: "Open Character Delay", exact: true }).first().press("Enter");
  await expect(inspector.getByRole("slider", { name: "Mix", exact: true })).toBeVisible();
  await checkThemes(app.locator(".mx"));
});
