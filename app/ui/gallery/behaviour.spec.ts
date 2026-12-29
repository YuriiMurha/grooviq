import { expect, type Locator, type Page } from "@playwright/test";
import { references } from "./contract";
import { capture, test, viewports } from "./fixture";

async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 30; step++) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error("Gallery control is unreachable through sequential keyboard navigation");
}

function focusPaint(control: Locator) {
  return control.evaluate((element) => {
    const style = getComputedStyle(element);
    // Riso draws corner marks in ::after and reserves its transparent outline for forced colours.
    const marks = getComputedStyle(element, "::after");
    const outline = style.outlineStyle === "none" || style.outlineColor === "rgba(0, 0, 0, 0)"
      ? null : style.outline;
    return {
      outline, shadow: style.boxShadow, border: style.borderColor, background: style.background,
      marks: marks.content === "none" ? "none" : marks.backgroundImage,
    };
  });
}

// Keep all four sizes for manual captures.
const sizes = process.env.GROOVIQ_GALLERY_CHECK ? [viewports[0], viewports[3]] : viewports;
for (const [width, height] of sizes) {
  for (const state of ["keyboard-focus", "hover"] as const) {
    test(`actual controls ${state} at ${width}x${height}`, async ({ page, browser, galleryErrors }, info) => {
      await page.setViewportSize({ width, height });
      for (const reference of references) {
        const frame = page.locator(`[data-reference="${reference.id}"]`);
        const control = frame.getByRole(reference.role, { name: reference.name, exact: reference.exact ?? true });
        if (state === "keyboard-focus") {
          const before = await focusPaint(control);
          await tabTo(page, control);
          await expect(control).toBeFocused();
          expect(await control.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
          await expect.poll(() => focusPaint(control), { message: reference.id + " changes paint on focus" })
            .not.toEqual(before);
        }
        await capture(page, browser, info, reference, state, galleryErrors);
      }
    });
  }
}

test("disabled device controls retain focus and reject edits until re-enabled", async ({ page, browser, galleryErrors }, info) => {
  const disable = page.getByRole("checkbox", { name: /Disable level/ });
  const level = page.getByRole("slider", { name: "Gallery level" });
  const amount = page.getByRole("slider", { name: "Gallery amount" });
  const sine = page.getByRole("radio", { name: "Sine", exact: true });
  const saw = page.getByRole("radio", { name: "Saw", exact: true });
  await disable.check();
  for (const control of [level, amount, sine]) {
    await expect(control).toBeDisabled();
    await tabTo(page, control);
    await page.keyboard.press("End");
    await expect(control).toBeFocused();
  }
  const box = (await saw.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(sine).toBeChecked();
  for (const slider of [level, amount]) {
    await slider.hover();
    await page.mouse.wheel(0, -400);
    // Let the wheel reach the control before grabbing it at its current position.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(slider).toHaveAttribute("aria-valuenow", "0.5");
    const bounds = (await slider.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 60, { steps: 4 });
    await page.mouse.up();
    await expect(slider).toHaveAttribute("aria-valuenow", "0.5");
  }
  await page.getByRole("switch", { name: "Gallery power" }).click();
  await expect(page.getByRole("switch", { name: "Gallery power" })).toBeChecked();

  for (const id of ["device.parameter.knob", "device.parameter.field", "device.choice"]) {
    await capture(page, browser, info, references.find((item) => item.id === id)!, "disabled", galleryErrors);
  }

  await disable.uncheck();
  for (const slider of [level, amount]) {
    await slider.press("End");
    await expect(slider).toHaveAttribute("aria-valuenow", "1");
  }
  await sine.press("End");
  await expect(saw).toBeChecked();
  await disable.check();
  for (const slider of [level, amount]) {
    await slider.dblclick({ force: true });
    await expect(slider).toHaveAttribute("aria-valuenow", "1");
  }
});

test("actual controls update generated state", async ({ page, browser, galleryErrors }, info) => {
  const level = page.getByRole("slider", { name: "Gallery level", exact: true });
  await tabTo(page, level);
  await page.keyboard.press("ArrowUp");
  await expect(level).toHaveAttribute("aria-valuenow", "0.51");
  await page.keyboard.press("Home");
  await expect(level).toHaveAttribute("aria-valuenow", "0");
  await level.dblclick();
  await expect(level).toHaveAttribute("aria-valuenow", "0.5");
  await level.scrollIntoViewIfNeeded();
  const knobBounds = await level.boundingBox();
  if (!knobBounds) throw new Error("Gallery level has no pointer target");
  const pointerX = knobBounds.x + knobBounds.width / 2;
  const pointerY = Math.round(knobBounds.y + knobBounds.height / 2);
  const drawnScale = await level.evaluate((element) => element.getBoundingClientRect().height / (element as HTMLElement).offsetHeight);
  const expectedDragValue = String(Number((0.5 + 18 / drawnScale / 180).toFixed(4)));
  await info.attach("gallery-drag-premise", { body: JSON.stringify({ drawnScale, pointerDelta: 18, expectedDragValue }), contentType: "application/json" });
  await page.mouse.move(pointerX, pointerY);
  await page.mouse.down();
  try {
    await page.mouse.move(pointerX, pointerY - 18);
    await expect(level, "held gallery drag updates the live value").toHaveAttribute("aria-valuenow", expectedDragValue);
    await expect(level).toHaveAttribute("aria-valuetext", "60%");
  } finally {
    await page.mouse.up();
  }
  await expect(level, "released gallery drag retains the live value").toHaveAttribute("aria-valuenow", expectedDragValue);
  await page.keyboard.press("End");
  await expect(level).toHaveAttribute("aria-valuenow", "1");
  const field = page.getByRole("slider", { name: "Gallery amount", exact: true });
  await tabTo(page, field);
  await page.keyboard.press("End");
  await expect(field).toHaveAttribute("aria-valuenow", "1");
  const power = page.getByRole("switch", { name: "Gallery power" });
  await power.click();
  await expect(power).toBeChecked();
  const sine = page.getByRole("radio", { name: "Sine", exact: true });
  await tabTo(page, sine);
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: "Triangle", exact: true })).toBeChecked();
  for (const name of ["Record", "Typing keyboard", "Metronome"]) {
    const button = page.getByRole("button", { name, exact: true });
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
  }
  const rack = page.getByRole("slider", { name: "Gallery rack volume" });
  await tabTo(page, rack);
  await page.keyboard.press("End");
  await expect(rack).toHaveAttribute("aria-valuenow", "1");
  for (const reference of references.filter((reference) => reference.id !== "transport.tempo" && reference.id !== "output.status")) {
    await capture(page, browser, info, reference, "interaction-result", galleryErrors);
  }
});

test("tempo edits commit accepted local values and discard invalid drafts", async ({ page, browser, galleryErrors }, info) => {
  const reference = references.find((item) => item.id === "transport.tempo");
  if (!reference) throw new Error("Tempo reference is missing");
  const field = page.getByRole("textbox", { name: "BPM", exact: true });
  const accepted = page.getByLabel("Accepted gallery tempo", { exact: true });
  const commits = page.getByLabel("Gallery tempo commits", { exact: true });
  await expect(field).toHaveValue("120.00");
  await expect(accepted).toHaveText("120.00");
  await expect(commits).toHaveText("0");
  await tabTo(page, field);
  await field.fill("132,5");
  await capture(page, browser, info, reference, "editing-draft", galleryErrors);
  await field.press("Enter");
  await expect(field, "tempo Enter committed accepted local value").toHaveValue("132.50");
  await expect(accepted).toHaveText("132.50");
  await expect(commits).toHaveText("1");
  await expect(field).not.toBeFocused();
  await capture(page, browser, info, reference, "committed-enter", galleryErrors);
  await field.fill("160");
  await field.press("Escape");
  await expect(field).toHaveValue("132.50");
  await expect(accepted).toHaveText("132.50");
  await expect(commits).toHaveText("1");
  await field.fill("not a tempo");
  await capture(page, browser, info, reference, "invalid-draft", galleryErrors);
  await field.press("Tab");
  await expect(field).toHaveValue("132.50");
  await expect(commits).toHaveText("1");
  await field.fill("144.25");
  await field.press("Tab");
  await expect(accepted).toHaveText("144.25");
  await expect(field).toHaveValue("144.25");
  await expect(commits).toHaveText("2");
  await capture(page, browser, info, reference, "committed-blur", galleryErrors);
});

test("output status shows generated device states and records opener requests only", async ({ page, browser, galleryErrors }, info) => {
  const reference = references.find((item) => item.id === "output.status");
  if (!reference) throw new Error("Output reference is missing");
  const frame = page.locator('[data-reference="output.status"]');
  const button = frame.getByRole("button");
  const scenario = frame.getByRole("combobox", { name: "Generated output state", exact: true });
  const requests = frame.getByLabel("Output opener requests", { exact: true });
  await expect(button).toHaveAccessibleName(/No output/);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(requests).toHaveText("0");
  await capture(page, browser, info, reference, "empty", galleryErrors);
  await tabTo(page, button);
  await button.press("Enter");
  await expect(requests, "generated output opener callback delivered").toHaveText("1");
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await scenario.selectOption("headphones");
  await expect(button).toHaveAccessibleName(/Generated headphones/);
  await expect(button.getByText("8 ms", { exact: true })).toBeVisible();
  const normalBorder = await button.evaluate(element => getComputedStyle(element).borderTopColor);
  await capture(page, browser, info, { ...reference, name: "Generated headphones", exact: false }, "headphones", galleryErrors);
  await scenario.selectOption("speakers");
  await expect(button).not.toHaveCSS("border-top-color", normalBorder);
  await expect(button).toHaveAttribute("title", /Playing on speakers/);
  await capture(page, browser, info, { ...reference, name: "Generated speakers", exact: false }, "warning", galleryErrors);
  await scenario.selectOption("long-name");
  await expect(requests).toHaveText("1");
});
