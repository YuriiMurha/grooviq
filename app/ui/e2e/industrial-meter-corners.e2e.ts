import type { Locator, Page } from "@playwright/test";
import { expect, generatedWav, project, test } from "./fixture";
import { themes } from "../src/theme/preference";

const themeSequence = [...themes.filter(({ id }) => id !== "industrial"), { id: "industrial", name: "Industrial" }];

type Surface = {
  name: string;
  locator: Locator;
  roundedRadius: number;
  pseudo?: "::after";
  edge?: "right";
};

test.use({ deviceScaleFactor: 4 });

async function checkRadii(surface: Surface, theme: string) {
  const corners = await surface.locator.evaluate((node, pseudo) => {
    const css = getComputedStyle(node, pseudo);
    return [css.borderTopLeftRadius, css.borderTopRightRadius, css.borderBottomRightRadius, css.borderBottomLeftRadius];
  }, surface.pseudo);
  const radius = theme === "industrial" ? 0 : surface.roundedRadius;
  expect.soft(corners, `${theme} ${surface.name} effective corners`).toEqual(Array<string>(4).fill(`${radius}px`));
}

async function paintedBox(surface: Surface) {
  return surface.locator.evaluate((node, pseudo) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    if (!pseudo) return { x, y, width, height };
    const css = getComputedStyle(node, pseudo);
    const shift = new DOMMatrixReadOnly(css.transform === "none" ? undefined : css.transform);
    return {
      x: x + parseFloat(css.left) + shift.m41,
      y: y + parseFloat(css.top) + shift.m42,
      width: parseFloat(css.width),
      height: parseFloat(css.height),
    };
  }, surface.pseudo);
}

async function checkPaintedCorner(page: Page, surface: Surface, theme: string) {
  await expect(surface.locator).toBeVisible();
  const box = await paintedBox(surface);
  expect(box.width, `${surface.name} painted width`).toBeGreaterThan(2 * surface.roundedRadius);
  expect(box.height, `${surface.name} painted height`).toBeGreaterThan(2 * surface.roundedRadius);
  const clip = {
    x: surface.edge === "right" ? Math.floor(box.x + box.width) - 4 : Math.floor(box.x) - 1,
    y: Math.floor(box.y) - 1,
    width: 6,
    height: 6,
  };
  const capture = async () => (await page.screenshot({ clip, scale: "device", animations: "disabled" })).toString("base64");
  const actual = await capture();

  // Capture both shapes at the same fractional origin and with the same live paint. A fixed
  // top-left pixel can report a rounded corner on a square control due to edge snapping.
  const reference = await surface.locator.evaluateHandle((node, pseudo) => {
    const style = document.createElement("style");
    document.head.append(style);
    node.setAttribute("data-corner-reference", "");
    return { style, selector: `[data-corner-reference]${pseudo ?? ""}`, node };
  }, surface.pseudo);
  const captureReference = async (radius: number) => {
    await reference.evaluate(({ style, selector }, radius) => {
      style.textContent = `${selector} { border-radius: ${radius}px !important; }`;
    }, radius);
    return capture();
  };
  const [square, rounded] = await (async () => {
    try {
      return [await captureReference(0), await captureReference(surface.roundedRadius)];
    } finally {
      await reference.evaluate(({ node, style }) => {
        node.removeAttribute("data-corner-reference");
        style.remove();
      });
      await reference.dispose();
    }
  })();

  const distances = await page.evaluate(async ({ actual, square, rounded }) => {
    const decode = async (png: string) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      if (image.width !== 24 || image.height !== 24) throw new Error("Expected a 6 CSS px corner at 4× device scale");
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("A painted corner requires a 2D pixel reader");
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const [livePixels, squarePixels, roundedPixels] = await Promise.all([actual, square, rounded].map(decode));
    const distance = (left: Uint8ClampedArray, right: Uint8ClampedArray) =>
      left.reduce((max, channel, index) => Math.max(max, Math.abs(channel - right[index])), 0);
    return {
      square: distance(livePixels, squarePixels),
      rounded: distance(livePixels, roundedPixels),
      betweenReferences: distance(squarePixels, roundedPixels),
    };
  }, { actual, square, rounded });

  const label = `${theme} ${surface.name} painted corner`;
  expect(distances.betweenReferences, `${label} has visible contrast between square and rounded`).toBeGreaterThan(10);
  const shape = theme === "industrial" ? "square" : "rounded";
  // Allow minor antialiasing differences while keeping the two shape matches disjoint.
  const tolerance = Math.min(8, distances.betweenReferences / 4);
  expect.soft(distances[shape], `${label} is ${shape} (RGB deltas ${JSON.stringify(distances)})`).toBeLessThanOrEqual(tolerance);
}

test("the mounted Snare well, lit clip light and pan marker go square in Industrial", async ({ startupPage: page }) => {
  await page.goto("/mixer-fixture.html");
  const snare = page.getByRole("region", { name: "Snare", exact: true });
  const well = snare.getByRole("img", { name: "Snare meter" });
  const clip = snare.getByRole("button", { name: "Clear Snare clip" });
  const pan = snare.getByRole("slider", { name: "Snare pan" });
  const marker: Surface = { name: "Snare pan marker", locator: pan, roundedRadius: 2, pseudo: "::after" };
  const surfaces: Surface[] = [
    { name: "Snare meter well", locator: well, roundedRadius: 3 },
    { name: "Snare lit clip light", locator: clip, roundedRadius: 2 },
    marker,
  ];

  await expect(clip).toBeEnabled();
  await expect(pan).toHaveAttribute("aria-valuetext", "C");
  const meterNode = await well.elementHandle();
  const bars = well.locator(".mx-meter-bar");
  const heights = () => bars.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
  await expect.poll(async () => Math.min(...await heights())).toBeGreaterThan(0);

  // This standalone fixture has no Settings dialog. Change the theme on the mounted document.
  for (const { id } of themeSequence) {
    await page.evaluate(id => { document.documentElement.dataset.theme = id; }, id);
    for (const surface of surfaces) {
      await checkRadii(surface, id);
      await checkPaintedCorner(page, surface, id);
    }
  }

  expect(await well.evaluate((node, original) => node === original, meterNode)).toBe(true);
  const industrialHeights = await heights();
  await expect.poll(async () => {
    const current = await heights();
    return current.every((height, index) => height > 0 && height !== industrialHeights[index]);
  }, { message: "both synthetic Snare peaks still animate the Industrial meter" }).toBe(true);
  const centered = await paintedBox(marker);
  await pan.press("Home");
  await expect(pan).toHaveAttribute("aria-valuetext", "L100");
  expect((await paintedBox(marker)).x).toBeLessThan(centered.x - 5);
  await clip.click();
  await expect(snare.getByRole("button", { name: "Snare has not clipped" })).toBeDisabled();
  expect(await page.evaluate(() => window.mixerFixture.log)).toEqual([
    { type: "param", phase: "live", target: { kind: "pan", nodeId: "n-snare" }, value: -1 },
    { type: "param", phase: "commit", target: { kind: "pan", nodeId: "n-snare" }, value: -1 },
    { type: "clearClip", nodeId: "n-snare" },
  ]);
});

test.describe("toolbar meter", () => {
  test.use({ seed: {
    project: project(["Silence"], { 1: [0] }),
    files: { "/qa/sounds/Silence.wav": { kind: "sample", wav: generatedWav({ samples: [0, 0, 0, 0] }) } },
  } });

  test("both mounted master tracks go square in Industrial", async ({ app }) => {
    const master = app.getByRole("img", { name: "Master level meter" });
    const original = await master.elementHandle();
    const tracks = master.locator(".meter-track");
    await expect(tracks).toHaveCount(2);
    const surfaces: Surface[] = [
      { name: "toolbar left meter track", locator: tracks.first(), roundedRadius: 1, edge: "right" },
      { name: "toolbar right meter track", locator: tracks.last(), roundedRadius: 1, edge: "right" },
    ];
    const bars = master.locator(".meter-bar");
    const widths = () => bars.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
    await expect.poll(widths).toEqual([0, 0]);
    await app.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(async () => Math.min(...await widths())).toBeGreaterThan(0);

    const html = app.locator("html");
    for (const { id, name } of themeSequence) {
      // theme-picker.e2e.ts exercises every Settings option. Keep the final Industrial switch
      // through Settings here so it repaints the live meter through the actual control.
      if (id === "industrial") {
        await app.getByRole("button", { name: /Silent \(QA mode\)/ }).click();
        const appearance = app.getByRole("radiogroup", { name: "Appearance" });
        await appearance.getByRole("radio", { name, exact: true }).click();
        await expect(html).toHaveAttribute("data-theme", id);
        await app.keyboard.press("Escape");
        await expect(appearance).toBeHidden();
      } else {
        await app.evaluate(id => { document.documentElement.dataset.theme = id; }, id);
        await expect(html).toHaveAttribute("data-theme", id);
      }
      for (const surface of surfaces) {
        await checkRadii(surface, id);
        await checkPaintedCorner(app, surface, id);
      }
    }

    expect(await master.evaluate((node, before) => node === before, original)).toBe(true);
    await expect.poll(async () => Math.min(...await widths())).toBeGreaterThan(0);
    await app.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(widths).toEqual([0, 0]);
  });
});
