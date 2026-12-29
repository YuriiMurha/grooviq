import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { test as base, expect, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { parseColor } from "../src/rack/palette";
import { themeTokenProblems } from "../src/theme/contract";
import { DEFAULT_THEME, type ThemeId } from "../src/theme/preference";
import { captureContext } from "./captureContext";
import { references } from "./contract";
import { referencePolicy } from "./catalog";

const test = base.extend<{ themeId: ThemeId; galleryErrors: string[] }>({
  themeId: [DEFAULT_THEME, { option: true }],
  galleryErrors: [async ({ page }, runTest) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") errors.push(`${message.type()}: ${message.text()}`);
    });
    await runTest(errors);
    expect(errors).toEqual([]);
  }, { auto: true }],
});
const source = captureContext();

async function readResolvedTheme(page: Page) {
  return page.locator("html").evaluate((root) => {
    const style = getComputedStyle(root);
    const names = Array.from(style).filter((name) => name.startsWith("--")).sort();
    return {
      id: root.getAttribute("data-theme"),
      tokens: Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).trim()])),
    };
  });
}

test.beforeEach(async ({ page, themeId }) => {
  await page.goto("/");
  await page.getByRole("combobox", { name: "Theme", exact: true }).selectOption(themeId);
  await expect(page.locator("html")).toHaveAttribute("data-theme", themeId);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator(".gallery-reference")).toHaveCount(references.length);
  expect(await page.evaluate(() => document.fonts.check("13px 'Manrope Variable'"))).toBe(true);
  const { tokens } = await readResolvedTheme(page);
  expect(themeTokenProblems((name) => tokens[name] ?? ""), `${themeId} resolves the theme contract`).toEqual([]);
});

test.afterEach(async ({ galleryErrors }, info) => {
  await info.attach("gallery-errors", { body: JSON.stringify(galleryErrors), contentType: "application/json" });
});

test("active theme resolves and paints the Record ink", async ({ page, themeId }, info) => {
  const { tokens } = await readResolvedTheme(page);
  if (themeId !== DEFAULT_THEME) {
    await page.getByRole("combobox", { name: "Theme", exact: true }).selectOption(DEFAULT_THEME);
    const fallback = await readResolvedTheme(page);
    expect(tokens, `${themeId} changes the resolved tokens from Riso fallback`).not.toEqual(fallback.tokens);
    await page.getByRole("combobox", { name: "Theme", exact: true }).selectOption(themeId);
    await expect(page.locator("html")).toHaveAttribute("data-theme", themeId);
  }

  const ink = parseColor(tokens["--rec"]);
  if (!ink) throw new Error(`${themeId} has no readable Record ink`);
  const expected = ink.map((channel) => Math.round(channel * 255));
  const dot = page.getByRole("button", { name: "Record", exact: true }).locator("svg");
  const png = await dot.screenshot({ animations: "disabled", scale: "css" });
  const actual = await page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Record ink needs a 2D pixel reader");
    context.drawImage(image, 0, 0);
    return [...context.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1).data];
  }, png.toString("base64"));
  await info.attach("record-ink", { body: JSON.stringify({ themeId, expected, actual }), contentType: "application/json" });
  expect(actual, `${themeId} Record dot matches --rec`).toEqual(expected);
});

async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 30; step++) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error("Gallery control is unreachable through sequential keyboard navigation");
}

async function capture(page: Page, browser: Browser, info: TestInfo,
  reference: typeof references[number], state: string, errors: readonly string[]) {
  const frame = page.locator(`[data-reference="${reference.id}"]`);
  const control = frame.getByRole(reference.role, { name: reference.name, exact: reference.exact ?? true });
  await expect(frame).toHaveCount(1);
  await frame.scrollIntoViewIfNeeded();
  if (state === "hover") await control.hover();
  await expect(control).toBeVisible();
  const cropBounds = await frame.boundingBox();
  expect(cropBounds).not.toBeNull();
  const context = await control.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const figure = element.closest(".gallery-reference");
    const witness = (label: string) => figure?.querySelector(`output[aria-label="${label}"]`)?.textContent ?? null;
    return { box: { x: box.x, y: box.y, width: box.width, height: box.height },
      cssViewport: { width: innerWidth, height: innerHeight }, dpr: devicePixelRatio,
      focusVisible: element.matches(":focus-visible"), focused: element === document.activeElement,
      hovered: element.matches(":hover"), value: element.getAttribute("aria-valuenow"),
      inputValue: element instanceof HTMLInputElement ? element.value : null,
      expanded: element.getAttribute("aria-expanded"), disabled: element.matches(':disabled, [aria-disabled="true"]'),
      classes: element.getAttribute("class"), visibleText: element.textContent, title: element.getAttribute("title"),
      fixture: { acceptedTempo: witness("Accepted gallery tempo"), tempoCommits: witness("Gallery tempo commits"),
        outputRequests: witness("Output opener requests"),
        outputMode: figure?.querySelector<HTMLSelectElement>('select[aria-label="Generated output state"]')?.value ?? null },
      pressed: element.getAttribute("aria-pressed"), checked: element.getAttribute("aria-checked"),
      selectedOptions: [...(element.closest('[role="radiogroup"]')?.querySelectorAll('[role="radio"][aria-checked="true"]') ?? [])]
        .map((option) => option.getAttribute("aria-label") ?? option.textContent),
      fonts: { status: document.fonts.status, family: getComputedStyle(document.body).fontFamily },
      reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches };
  });
  expect(context.box.width).toBeGreaterThan(0);
  expect(context.box.height).toBeGreaterThan(0);
  if (state === "hover") expect(context.hovered).toBe(true);
  expect(context.cssViewport).toEqual(page.viewportSize());
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const { id: themeId, tokens } = await readResolvedTheme(page);
  const resolvedTokensSha256 = createHash("sha256").update(JSON.stringify(tokens)).digest("hex");
  const png = await frame.screenshot({ animations: "disabled", scale: "css" });
  const name = `${reference.id}.${state}`;
  const capturePhase = process.env.GROOVIQ_GALLERY_CASE_PHASE ?? "candidate";
  const path = info.outputPath(`${name}.png`);
  writeFileSync(path, png, { flag: "wx" });
  const manifest = {
    schemaVersion: 3,
    captureId: `${capturePhase}.${info.project.name}.${reference.id}.${state}.${context.cssViewport.width}x${context.cssViewport.height}`,
    capturePhase,
    semanticId: reference.id, semanticFamily: reference.family, sourceComponent: reference.source, state,
    approvedPixelReference: referencePolicy.approvedPixelReference,
    variant: reference.id === "device.parameter.field" ? "field" : reference.id === "device.parameter.knob" ? "knob" : "default",
    support: "actual imported component", source,
    theme: { id: themeId, resolvedTokensSha256 },
    errorsObservedBeforeCapture: [...errors], completeCaseErrorAttachment: "gallery-errors",
    browser: { project: info.project.name, engine: browser.browserType().name(), version: browser.version() }, ...context, cropBounds,
    viewportState: context.cssViewport.width === 900 ? "compact" : "desktop",
    renderer: "existing DOM/SVG controls; no canvas, native engine or audio fixture",
    png: { path, bytes: png.length, sha256: createHash("sha256").update(png).digest("hex"),
      width: png.readUInt32BE(16), height: png.readUInt32BE(20), scale: "css" },
  };
  const record = info.outputPath(`${name}.json`);
  writeFileSync(record, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  await info.attach(`${name}-candidate`, { path, contentType: "image/png" });
  await info.attach(`${name}-manifest`, { path: record, contentType: "application/json" });
  if (process.env.GROOVIQ_GALLERY_APPROVED_BASELINES === "1") {
    expect(png).toMatchSnapshot(`${name}.${context.cssViewport.width}x${context.cssViewport.height}.png`);
  }
}

for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1080], [900, 560]]) {
  for (const state of ["normal", "keyboard-focus", "hover"] as const) {
    test(`actual controls ${state} at ${width}x${height}`, async ({ page, browser, galleryErrors }, info) => {
      await page.setViewportSize({ width, height });
      for (const reference of references) {
        const frame = page.locator(`[data-reference="${reference.id}"]`);
        const control = frame.getByRole(reference.role, { name: reference.name, exact: reference.exact ?? true });
        if (state === "keyboard-focus") {
          await tabTo(page, control);
          await expect(control).toBeFocused();
          expect(await control.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
        }
        await capture(page, browser, info, reference, state, galleryErrors);
      }
    });
  }
}

test("native sliders keep their keyboard and pointer ranges at both zoom levels", async ({ page }) => {
  for (const zoom of [1, 2]) {
    await page.evaluate(scale => { document.body.style.zoom = String(scale); }, zoom);
    const disabled = page.getByRole("slider", { name: "Gallery fade in" });
    await expect(disabled).toBeDisabled();
    for (const [name, maximum] of [["Gallery swing", 100], ["Gallery fade out", 3]] as const) {
      const slider = page.getByRole("slider", { name });
      await slider.press("End");
      await expect(slider).toHaveValue(String(maximum));
      await slider.press("ArrowLeft");
      await expect(slider).toHaveValue(String(maximum - 1));
      await slider.press("Home");
      await expect(slider).toHaveValue("0");
      await slider.scrollIntoViewIfNeeded();
      const bounds = (await slider.boundingBox())!;
      const mid = bounds.y + bounds.height / 2;
      await page.mouse.move(bounds.x + 6 * zoom, mid);
      await page.mouse.down();
      try {
        await page.mouse.move(bounds.x + bounds.width - 6 * zoom, mid, { steps: 6 });
        await expect(slider).toHaveValue(String(maximum));
        await page.mouse.move(bounds.x + 6 * zoom, mid, { steps: 6 });
        await expect(slider).toHaveValue("0");
      } finally {
        await page.mouse.up();
      }
    }
  }
});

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
  await expect(button).toHaveAccessibleName("No output");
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
  await expect(frame.locator(".chip-latency")).toHaveText("8 ms");
  await expect(button).not.toHaveClass(/warn/);
  await capture(page, browser, info, { ...reference, name: "Generated headphones", exact: false }, "headphones", galleryErrors);
  await scenario.selectOption("speakers");
  await expect(button).toHaveClass(/warn/);
  await expect(button).toHaveAttribute("title", "Playing on speakers: the room can hear it");
  await capture(page, browser, info, { ...reference, name: "Generated speakers", exact: false }, "warning", galleryErrors);
  await page.setViewportSize({ width: 900, height: 560 });
  await scenario.selectOption("long-name");
  await expect(button).toHaveAccessibleName(/Generated headphones with an intentionally long interface name/);
  await button.scrollIntoViewIfNeeded();
  const bounds = await button.boundingBox();
  if (!bounds) throw new Error("Generated output chip has no bounds");
  expect(bounds.height).toBe(32);
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(900);
  await expect(requests).toHaveText("1");
  await capture(page, browser, info, { ...reference, name: "Generated headphones", exact: false }, "long-name-compact", galleryErrors);
});
