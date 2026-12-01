import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type effectParams from "../../../tests/fixtures/effect-params.json";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";

const params = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-params.json", import.meta.url), "utf8",
)) as typeof effectParams;
const presets = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets;

test("Multiband edits only the focused band and rejects edits without a usable bank", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const response = await page.goto("/src/devices/multiband-compressor/fixture.html");
  expect(response?.ok()).toBe(true);

  const band = page.getByRole("radiogroup", { name: "Band to edit" });
  const gain = page.getByRole("slider", { name: "Low Gain" });
  const writes = page.getByLabel("Host writes");
  const picker = page.getByRole("button", { name: /^Factory preset:/ });
  const hold = page.getByRole("button", { name: "Hold host" });
  const init = params.ott.map(param => param.default);
  const edited = params.ott.map(param => param.id === "low_gain" ? param.max : param.default);

  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(init));
  await band.getByRole("radio", { name: "Mid" }).press("ArrowLeft");
  await expect(band.getByRole("radio", { name: "Low" })).toBeFocused();
  await expect(gain).toHaveAttribute("aria-valuenow", "0");

  await gain.scrollIntoViewIfNeeded();
  const bounds = await gain.boundingBox();
  if (!bounds) throw new Error("Low Gain knob is outside the viewport");
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 24);
  await expect(gain).not.toHaveAttribute("aria-valuenow", "0");
  await expect(writes).toHaveText("0");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(gain).toHaveAttribute("aria-valuenow", "0");
  await expect(writes).toHaveText("0");
  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(init));

  await gain.press("End");
  await expect(writes).toHaveText("1");
  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(edited));
  await band.getByRole("radio", { name: "Low" }).press("End");
  const highGain = page.getByRole("slider", { name: "High Gain", includeHidden: true });
  await expect(highGain).toHaveAttribute("aria-valuenow", "0");

  await hold.click();
  await expect(picker).toBeDisabled();
  const gainedFocus = await highGain.evaluate((node: HTMLElement) => {
    node.focus();
    return node.ownerDocument.activeElement === node;
  });
  expect(gainedFocus).toBe(false);
  await page.keyboard.press("End");
  await expect(writes).toHaveText("1");
  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(edited));
  await hold.click();

  await picker.press("Enter");
  await page.getByRole("option", { name: "Air Bloom" }).click();
  await expect(writes).toHaveText("2");
  await expect(writes).toHaveAttribute("data-bank", JSON.stringify(presets.ott["Air Bloom"]));

  await page.getByRole("button", { name: "Malformed bank" }).click();
  await expect(page.getByRole("status", { name: "", exact: true })).toBeVisible();
  await expect(page.getByRole("slider")).toHaveCount(0);
  await expect(picker).toHaveCount(0);
  await expect(writes).toHaveText("2");
});
