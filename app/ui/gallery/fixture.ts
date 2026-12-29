import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { test as base, expect, type Browser, type Page, type TestInfo } from "@playwright/test";
import { themeTokenProblems } from "../src/theme/contract";
import { DEFAULT_THEME, type ThemeId } from "../src/theme/preference";
import { captureContext } from "./captureContext";
import { references } from "./contract";
import { referencePolicy } from "./catalog";

export const viewports = [[1280, 800], [1440, 900], [1920, 1080], [900, 560]] as const;

export const test = base.extend<{ themeId: ThemeId; galleryErrors: string[] }>({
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
const source = process.env.GROOVIQ_GALLERY_CHECK ? undefined : captureContext();

export async function readResolvedTheme(page: Page) {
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

export async function capture(page: Page, browser: Browser, info: TestInfo,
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
  if (!source) return;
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
