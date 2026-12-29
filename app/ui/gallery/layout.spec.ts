import { expect, type Page } from "@playwright/test";
import { parseColor } from "../src/rack/palette";
import { DEFAULT_THEME } from "../src/theme/preference";
import { references } from "./contract";
import { capture, readResolvedTheme, test, viewports } from "./fixture";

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

async function checkLayout(page: Page) {
  const { overflow, problems } = await page.locator("[data-reference]").evaluateAll(frames => {
    const problems: string[] = [];
    function checkOverlap(boxes: DOMRect[], label: string) {
      for (const [i, a] of boxes.entries()) {
        for (let j = i + 1; j < boxes.length; j++) {
          const b = boxes[j];
          if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
            problems.push(`${label}: ${i} overlaps ${j}`);
          }
        }
      }
    }
    const boxes = frames.map(frame => frame.getBoundingClientRect());
    checkOverlap(boxes, "gallery figures");
    for (const [i, frame] of frames.entries()) {
      const id = frame.getAttribute("data-reference");
      const box = boxes[i];
      if (!box.width || !box.height || box.left < 0 || box.right > innerWidth) problems.push(`${id} outside viewport`);
      const controls = [...frame.querySelectorAll("button, input, select, [role=slider], [role=radio], [role=switch]")];
      const targets = controls.map(control => control.getBoundingClientRect());
      checkOverlap(targets, `${id} controls`);
      for (const c of targets) {
        if (!c.width || !c.height || c.left < box.left || c.right > box.right || c.top < box.top || c.bottom > box.bottom) {
          problems.push(`${id} has a hidden or clipped control`);
        }
      }
    }
    return { overflow: document.documentElement.scrollWidth > innerWidth, problems };
  });
  expect(overflow).toBe(false);
  expect(problems).toEqual([]);
}

for (const [width, height] of viewports) {
  test(`controls fit without overlap at ${width}x${height}`, async ({ page, browser, galleryErrors }, info) => {
    await page.setViewportSize({ width, height });
    await checkLayout(page);
    for (const reference of references) {
      await capture(page, browser, info, reference, "normal", galleryErrors);
    }
  });
}

test("a long output name fits the compact gallery", async ({ page, browser, galleryErrors }, info) => {
  const reference = references.find(item => item.id === "output.status")!;
  const frame = page.locator('[data-reference="output.status"]');
  const button = frame.getByRole("button");
  const scenario = frame.getByRole("combobox");
  await page.setViewportSize({ width: 900, height: 560 });
  await scenario.selectOption("long-name");
  await expect(button).toHaveAccessibleName(/Generated headphones with an intentionally long interface name/);
  await button.scrollIntoViewIfNeeded();
  const bounds = await button.boundingBox();
  if (!bounds) throw new Error("Generated output chip has no bounds");
  expect(bounds.height).toBe(32);
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(900);
  await checkLayout(page);
  await capture(page, browser, info, { ...reference, name: "Generated headphones", exact: false }, "long-name-compact", galleryErrors);
});
