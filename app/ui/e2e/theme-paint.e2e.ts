import type { Locator } from "@playwright/test";
import { THEME_PREFERENCE_KEY } from "../src/theme/preference";
import { colourDistance, expect, pixelsAt, test, workspaceReady } from "./fixture";
import { canvas, twoChannels } from "./rollHelpers";

test.use({ seed: { project: twoChannels([]) } });

const themes = [
  { id: "riso", overlay: [4, 4, 22], control: [3, 4, 16] },
  { id: "taste", overlay: [8, 9, 10], control: [8, 9, 10] },
  { id: "luminous", overlay: [10, 11, 13], control: [10, 11, 13] },
] as const;

const rgba = (rgb: readonly number[], alpha: number) => `rgba(${rgb.join(", ")}, ${alpha})`;

async function expectTint(element: Locator, property: string, token: string, percent: number) {
  const { painted, expected } = await element.evaluate((node, { property, token, percent }) => {
    const style = getComputedStyle(node);
    const probe = document.createElement("span");
    document.body.append(probe);
    // Compare both color formats at the precision of legacy rgba() in Chromium.
    const normalize = (value: string) => {
      probe.style.color = "";
      probe.style.color = `color-mix(in srgb, ${value}, transparent 0%)`;
      const srgb = getComputedStyle(probe).color;
      const match = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+) \/ ([\d.]+)\)$/.exec(srgb);
      if (!match) throw new Error(`Expected a translucent sRGB color, got ${srgb}`);
      return match.slice(1).map((value) => Math.round(Number(value) * 255));
    };
    const painted = normalize(style.getPropertyValue(property));
    const expected = normalize(`color-mix(in srgb, ${style.getPropertyValue(token)} ${percent}%, transparent)`);
    probe.remove();
    return { painted, expected };
  }, { property, token, percent });
  expect.soft(painted, `${property} at ${percent}% of ${token}`).toEqual(expected);
}

for (const { id, overlay, control } of themes) {
  test(`${id} paints shell depth and device grids`, async ({ app, mock }) => {
    await app.evaluate(({ id, key }) => localStorage.setItem(key, id), { id, key: THEME_PREFERENCE_KEY });
    await app.reload();
    await workspaceReady(app);
    await expect(app.locator("html")).toHaveAttribute("data-theme", id);
    const stop = app.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible();
    const outerShadow = `${rgba(control, 0.5)} 0px 1px 0px`;
    for (const button of [stop, app.getByRole("button", { name: "Test tone", exact: true })]) {
      expect.soft(await button.evaluate((node) => getComputedStyle(node).boxShadow), "control's outer shadow").toContain(outerShadow);
    }

    const overlayShadow = `${rgba(overlay, 0.9)} 0px 22px 46px -20px`;
    await app.getByRole("button", { name: /Silent \(QA mode\)/ }).click();
    const settings = app.getByRole("dialog", { name: "Settings" });
    await expect(settings).toBeVisible();
    expect.soft(await settings.evaluate((node) => getComputedStyle(node).boxShadow), "Settings popover shadow").toBe(overlayShadow);
    await app.keyboard.press("Escape");
    await expect(settings).toBeHidden();

    await app.getByRole("button", { name: /^Bass / }).click({ button: "right" });
    const menu = app.getByRole("menu", { name: "Bass channel" });
    await expect(menu).toBeVisible();
    expect.soft(await menu.evaluate((node) => getComputedStyle(node).boxShadow), "channel menu shadow").toBe(overlayShadow);
    const body = app.locator("body");
    const sample = [{ x: 3, y: 3 }];
    const [before] = await pixelsAt(app, body, sample);
    await menu.getByRole("menuitem", { name: "Remove channel…" }).click();
    const dialog = app.getByRole("dialog", { name: "Remove Bass?" });
    await expect(dialog).toBeVisible();
    expect.soft(await dialog.evaluate((node) => getComputedStyle(node).boxShadow), "modal shadow").toBe(overlayShadow);
    const [dimmed] = await pixelsAt(app, body, sample);
    const composited = overlay.map((channel, index) => 0.66 * channel + 0.34 * before[index]);
    expect.soft(colourDistance(dimmed, composited), `scrim pixel was ${dimmed}, expected ${composited}`).toBeLessThan(3);
    await app.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    const bpm = app.getByRole("textbox", { name: "BPM" });
    await mock.eval("m => m.refuseNext('project_edit', 'tempo refused')");
    await bpm.fill("137");
    await bpm.press("Enter");
    const toast = app.getByRole("status", { name: "Messages" }).locator(".toast").filter({ hasText: "tempo refused" });
    await expect(toast).toBeVisible();
    expect.soft(await toast.evaluate((node) => getComputedStyle(node).boxShadow), "toast shadow")
      .toBe(`${rgba(overlay, 0.9)} 0px 12px 30px -16px`);

    await app.keyboard.press("F7");
    await expect(canvas(app)).toBeVisible();
    await expectTint(app.locator(".roll-key:not(.black)").first(), "border-bottom-color", "--bg", 25);
    await app.keyboard.press("F7");
    await expect(canvas(app)).toBeHidden();

    await app.getByRole("button", { name: "Edit the Bass synth" }).click();
    const filter = app.getByRole("img", { name: "Filter response" });
    await expect(filter).toBeVisible();
    await expectTint(filter.locator(".dw-grid.minor").first(), "stroke", "--paper", 3);
    await expectTint(filter.locator(".dw-grid.dash"), "stroke", "--paper", 10);
  });
}

test("paints a modal scrim when the backdrop cannot inherit its theme token", async ({ app, mock }) => {
  await app.evaluate((key) => localStorage.setItem(key, "taste"), THEME_PREFERENCE_KEY);
  await app.reload();
  await workspaceReady(app);
  await expect(app.locator("html")).toHaveAttribute("data-theme", "taste");
  // An unregistered custom property's initial value is guaranteed-invalid, as if inheritance failed.
  await app.addStyleTag({ content: "dialog.modal { --overlay-scrim: initial; }" });

  const mute = app.getByRole("button", { name: "Mute Bass" });
  await mute.focus();
  await expect(mute).toBeFocused();
  const bounds = await mute.boundingBox();
  if (!bounds) throw new Error("Mute Bass is outside the viewport");
  const body = app.locator("body");
  const sample = [{ x: 3, y: 3 }];
  const [before] = await pixelsAt(app, body, sample);

  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  await expect(dialog).toBeVisible();
  const backdrop = await dialog.evaluate((node) => {
    const style = getComputedStyle(node, "::backdrop");
    return { token: style.getPropertyValue("--overlay-scrim"), paint: style.backgroundColor };
  });
  expect(backdrop.token, "inherited CSS token").toBe("");
  const fallback = [4, 4, 22];
  expect.soft(backdrop.paint, "computed fallback backdrop paint").toBe(rgba(fallback, 0.66));
  const [dimmed] = await pixelsAt(app, body, sample);
  const composited = fallback.map((channel, index) => 0.66 * channel + 0.34 * before[index]);
  expect(colourDistance(dimmed, composited), `fallback scrim pixel was ${dimmed}, expected ${composited}`).toBeLessThan(3);

  expect(await dialog.evaluate((node) => node.matches(":modal"))).toBe(true);
  await expect(dialog.getByRole("button", { name: "Export…", exact: true })).toBeFocused();
  const wasMuted = (await mock.view()).channels[0].mute;
  await app.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  expect((await mock.view()).channels[0].mute).toBe(wasMuted);
  await expect(dialog).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(mute).toBeFocused();
  await mute.click();
  await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(!wasMuted);
});
