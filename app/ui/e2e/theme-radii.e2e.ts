import type { Locator, Page, TestInfo } from "@playwright/test";
import type { MixerSnapshot } from "../src/api/mixer";
import { themes, type ThemeId } from "../src/theme/preference";
import { gridCells, colourDistance, expect, grid, pixelsAt, project, soundsFor, test } from "./fixture";
import { canvas, local, nextFrame, sessionNotes, settled, stats, token, tool } from "./rollHelpers";

const generated = project(["Kick", "Bass"]);
generated.channels[0].frames = 48_000;
generated.channels[0].sampler = { start: 0.15, end: 0.85, loop: 1, loop_start: 0.35 };
Object.assign(generated.channels[1], { kind: "synth", sample: null, preset: "Init" });
generated.pattern.notes = [
  { channel: 1, tick: 240, velocity: 1 },
  { id: 10, channel: 2, tick: 480, length: 480, key: 60, velocity: 1 },
  { id: 11, channel: 2, tick: 1440, length: 480, key: 64, velocity: 1, slide: true },
];
test.use({ seed: { project: generated, files: soundsFor(["Kick"]) }, deviceScaleFactor: 1 });

const roundedThemes = themes.filter(({ id }) => id !== "industrial");
const setTheme = (page: Page, theme: ThemeId) => page.evaluate((id) => {
  document.documentElement.dataset.theme = id;
}, theme);

async function capture(surface: Locator, info: TestInfo, name: string) {
  await surface.screenshot({ path: info.outputPath(`${name}.png`), scale: "css" });
}

async function captureRounded(page: Page, surface: Locator, info: TestInfo) {
  for (const { id } of roundedThemes) {
    await setTheme(page, id);
    await nextFrame(page);
    await capture(surface, info, id);
  }
  await setTheme(page, "riso");
  await nextFrame(page);
}

type CanvasContexts = HTMLCanvasElement & { radiusTestContexts?: string[] };
type TauriWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
};
const rackRegion = (page: Page) => page.getByRole("region", { name: "Channel rack" });
const contextCalls = (surface: Locator) => surface.evaluate((el: CanvasContexts) => el.radiusTestContexts);

async function noteCorner(page: Page, roll: Locator, origin: { x: number; y: number }, color: number[]) {
  const offsets = [-1, 0, 1];
  const { x, y } = origin;
  // A clipped screenshot can shift by a pixel at a fractional canvas origin. Locate each
  // straight edge away from the corner before checking their intersection in the same image.
  const [top, left, corners] = [
    offsets.map((dy) => ({ x: x + 8, y: y + dy })),
    offsets.map((dx) => ({ x: x + dx, y: y + 7 })),
    offsets.flatMap((dy) => offsets.map((dx) => ({ x: x + dx, y: y + dy }))),
  ];
  const pixels = await pixelsAt(page, roll, [...top, ...left, ...corners]);
  const matches = (pixel: number[]) => colourDistance(pixel, color) < 8;
  const row = pixels.slice(0, top.length).findIndex(matches);
  const column = pixels.slice(top.length, top.length + left.length).findIndex(matches);
  expect(row, "the top of the note is painted").toBeGreaterThanOrEqual(0);
  expect(column, "the left side of the note is painted").toBeGreaterThanOrEqual(0);
  return pixels[top.length + left.length + row * offsets.length + column];
}

for (const backend of ["webgl2", "canvas2d"] as const) {
  test.describe(backend, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((useGL) => {
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (this: CanvasContexts, kind: string, options?: unknown) {
          if (!this.matches(".step-grid-canvas, .roll-canvas")) return get.call(this, kind, options);
          if (kind === "webgl2" && !useGL) return null;
          const context = get.call(this, kind, options);
          if (context) (this.radiusTestContexts ??= []).push(kind);
          return context;
        } as typeof get;
      }, backend === "webgl2");
    });

    test("rack fill, preview, focus ring and playhead band follow the live radius", async ({ app, mock }, info) => {
      const rack = grid(app);
      await rack.focus();
      const element = await rack.elementHandle();
      const contexts = await contextCalls(rack);
      expect(contexts?.[0]).toBe(backend === "webgl2" ? "webgl2" : "2d");
      const cellPoint = await gridCells(app);
      const { x, y, left, top, right, bottom } = cellPoint(0, 1);
      // The step, the high note's 3px preview bar, and the ring around the first step.
      const fill = [{ x, y }, { x: left, y: top }];
      const note = cellPoint(1, 6);
      const preview = [{ x: note.x, y: note.top + 4 }, { x: note.left, y: note.top + 4 }];
      // Sample the outer miter at 1,1. At the stroke centerline a round join can still cover it.
      const focus = [{ x: cellPoint(0, 0).x, y: top - 2 }, { x: 1, y: top - 3 }];
      const points = [...fill, ...preview, ...focus];
      const pixels = () => pixelsAt(app, rack, points);
      await captureRounded(app, rack, info);
      const before = await pixels();
      expect(colourDistance(before[0], before[1]), "Riso step corner is rounded").toBeGreaterThan(20);
      await setTheme(app, "industrial");
      const ink = await token(app, "--ink-1");
      await expect.poll(async () => colourDistance((await pixels())[0], ink)).toBeLessThan(8);
      const [fillCenter, fillCorner, previewCenter, previewCorner, focusEdge, focusCorner] = await pixels();
      await capture(rack, info, "industrial");
      expect.soft(colourDistance(fillCenter, fillCorner), "Industrial step corner has the same fill as its center").toBeLessThan(8);
      expect.soft(colourDistance(previewCenter, await token(app, "--ink-2")), "rack note preview is painted").toBeLessThan(8);
      expect.soft(colourDistance(previewCenter, previewCorner), "Industrial preview fills its corner").toBeLessThan(8);
      expect.soft(colourDistance(focusEdge, await token(app, "--grid-focus")), "rack focus edge is painted").toBeLessThan(8);
      expect.soft(colourDistance(focusEdge, focusCorner), "Industrial focus ring reaches its corner").toBeLessThan(8);
      await expect(rack).toBeFocused();

      // Industrial ships without a second-ink offset. Expose that layer with the same palette
      // and radius so a rounded shadow cannot hide under the step.
      const offset = await app.addStyleTag({ content: ':root[data-theme="industrial"] { --reg-x: 2px; --reg-y: 2px; }' });
      await setTheme(app, "riso");
      await nextFrame(app);
      await setTheme(app, "industrial");
      await nextFrame(app);
      const [shadowCorner] = await pixelsAt(app, rack, [{ x: right + 1, y: bottom + 1 }]);
      expect.soft(colourDistance(shadowCorner, await token(app, "--ink-1b")), "offset second ink reaches its corner").toBeLessThan(8);
      await offset.evaluate((style) => { style.parentNode?.removeChild(style); });

      // The playhead's band behind step 2: its top and bottom edges with a corner of each, and the
      // top edge off the column.
      const last = await rack.evaluate(el => el.clientHeight - 1);
      const band = [{ x, y: 0 }, { x: left - 3, y: 0 }, { x, y: last }, { x: left - 3, y: last }, { x: cellPoint(0, 3).x, y: 0 }];
      const bandCorners = async () => {
        const [top, topCorner, bottom, bottomCorner, clear] = await pixelsAt(app, rack, band);
        const cuts = [colourDistance(top, topCorner), colourDistance(bottom, bottomCorner)];
        return { painted: colourDistance(top, clear), least: Math.min(...cuts), most: Math.max(...cuts) };
      };
      await mock.eval("(m) => { m.hold(250); m.state.transport.playing = true; }");
      await expect.poll(async () => (await bandCorners()).painted, { message: "the playhead's band is painted" }).toBeGreaterThan(20);
      expect.soft((await bandCorners()).most, "Industrial playhead band reaches its corners").toBeLessThan(8);
      await setTheme(app, "riso");
      await expect.poll(async () => (await bandCorners()).least, { message: "Riso playhead band corners are rounded" }).toBeGreaterThan(20);
      await mock.eval("(m) => { m.state.transport.playing = false; }");

      await expect.poll(pixels).toEqual(before);
      expect(await rack.evaluate((node, original) => node === original, element)).toBe(true);
      expect(await contextCalls(rack)).toEqual(contexts);
      await expect(rack).toBeFocused();
    });

    test("roll note corners repaint in place while focus and selection survive", async ({ app, mock }, info) => {
      // The linked 16-step axis then spans 720 px including its trailing gap.
      // Put both note edges on whole pixels so a square corner is unambiguous.
      await app.setViewportSize({ width: 1279, height: 800 });
      // Opening the second row's preview keeps the steps in view.
      await grid(app).click({ position: (await gridCells(app))(1, 2) });
      const roll = canvas(app);
      await expect(roll).toBeVisible();
      await expect(rackRegion(app)).toBeVisible();
      await app.getByRole("separator", { name: "Notes height" }).press("ArrowDown");
      await settled(app);
      await tool(app, "Select").click();
      const noteGrid = app.getByRole("group", { name: "Piano roll note grid" });
      const status = app.getByRole("status", { name: "Focused piano roll note" });
      await noteGrid.focus();
      await expect(status).toContainText(/C4.*unselected/i);
      const { keyPx, tickPx } = (await stats(app)).view;
      const center = await local(app, 480, 60);
      const top = center.y - keyPx / 2;
      const fill = { x: center.x + 8, y: center.y };
      const corner = { x: Math.round(center.x), y: Math.round(top) };
      const focus = { x: center.x - 2, y: top - 2 };
      const slide = await local(app, 1440, 64);
      const slideSamples = [
        { x: slide.x + 8, y: slide.y },
        { x: slide.x + 480 * tickPx - 6, y: slide.y - keyPx / 2 + 1 },
        { x: slide.x + 480 * tickPx - 6, y: slide.y + keyPx / 2 - 3 },
      ];
      const body = () => pixelsAt(app, roll, [fill, corner, focus]);
      const baseInk = await token(app, "--ink-2");
      await expect.poll(async () => colourDistance((await body())[0], baseInk)).toBeLessThan(8);
      const baseCorner = await noteCorner(app, roll, corner, baseInk);
      if (backend === "webgl2") expect(colourDistance(baseCorner, baseInk), "Riso GL note corner is rounded").toBeGreaterThan(20);
      else expect(colourDistance(baseCorner, baseInk), "Canvas 2D already paints a square Riso note").toBeLessThan(8);

      await app.keyboard.press("Enter");
      await expect(status).toContainText(/C4.*, selected/i);
      await captureRounded(app, roll, info);
      const before = await body();
      const element = await roll.elementHandle();
      const builds = (await stats(app)).bufferBuilds;
      const notes = await sessionNotes(mock);
      const contexts = await contextCalls(roll);
      expect((await stats(app)).renderer).toBe(backend);
      expect(contexts?.[0]).toBe(backend === "webgl2" ? "webgl2" : "2d");

      await setTheme(app, "industrial");
      const ink = await token(app, "--ink-2");
      const select = await token(app, "--roll-select");
      await expect.poll(async () => colourDistance((await body())[0], ink)).toBeLessThan(8);
      const [, , bracket] = await body();
      const selectedCorner = await noteCorner(app, roll, corner, select);
      await capture(roll, info, "industrial-selected");
      expect.soft(colourDistance(selectedCorner, select), "Industrial selected note reaches its corner").toBeLessThan(8);
      expect(colourDistance(bracket, await token(app, "--grid-focus")), "focus bracket remains visible").toBeLessThan(8);
      const [slideFill, slideTop, slideBottom] = await pixelsAt(app, roll, slideSamples);
      const slideInk = await token(app, "--ink-2b");
      expect(colourDistance(slideFill, slideInk)).toBeLessThan(8);
      expect(colourDistance(slideTop, slideInk)).toBeLessThan(8);
      expect(colourDistance(slideBottom, slideInk), "the slide's bottom stays cut away").toBeGreaterThan(20);
      await expect(status).toContainText(/C4.*, selected/i);
      await expect(noteGrid).toBeFocused();
      expect((await stats(app)).bufferBuilds).toBe(builds);

      await setTheme(app, "riso");
      await expect.poll(body).toEqual(before);
      expect((await stats(app)).bufferBuilds).toBe(builds);
      expect(await roll.evaluate((node, original) => node === original, element)).toBe(true);
      expect(await contextCalls(roll)).toEqual(contexts);
      await expect(noteGrid).toBeFocused();
      await app.keyboard.press("ArrowRight");
      await expect(status).toContainText(/E4.*unselected/i);
      await app.keyboard.press("ArrowLeft");
      await expect(status).toContainText(/C4.*, selected/i);
      await app.keyboard.press("Escape");
      await expect(status).toContainText(/C4.*unselected/i);
      await setTheme(app, "industrial");
      await expect.poll(async () => colourDistance((await body())[0], ink)).toBeLessThan(8);
      expect.soft(colourDistance(await noteCorner(app, roll, corner, ink), ink), "Industrial ordinary note reaches its corner").toBeLessThan(8);
      expect(await sessionNotes(mock)).toEqual(notes);
    });
  });
}

test.describe("CSS corner roles", () => {
  const withMissing = structuredClone(generated);
  withMissing.channels.push({ ...withMissing.channels[0], id: 3, name: "Missing", sample: "/qa/sounds/Missing.wav", embedded: false });
  withMissing.nextId = 4;
  test.use({ seed: { project: withMissing, files: soundsFor(["Kick"]) } });

  test("mounted synth, sampler, mixer and transport controls inherit their theme radii", async ({ app, mock }, info) => {
    const deviceButton: Record<ThemeId, number> = {
      riso: 3, "slate-system": 4, industrial: 0, taste: 999, luminous: 999, console: 999,
    };
    const preset = { ...deviceButton, riso: 2 };
    const check = async (controls: Array<[Locator, number | Record<ThemeId, number>, number[]?]>) => {
      for (const { id } of [...roundedThemes, { id: "industrial" as const }, roundedThemes[0]]) {
        await setTheme(app, id);
        for (const [control, expected, roundedCorners = [0, 1, 2, 3]] of controls) {
          const radius = typeof expected === "number" ? expected : expected[id];
          await expect(control).toBeVisible();
          const radii = await control.evaluate((node) => {
            const style = getComputedStyle(node);
            return [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius];
          });
          expect.soft(radii, `${id}: ${control}`).toEqual([0, 1, 2, 3].map((corner) =>
            id !== "industrial" && roundedCorners.includes(corner) ? `${radius}px` : "0px",
          ));
        }
      }
    };
    await app.getByRole("button", { name: "Edit the Bass synth" }).click();
    const synth = app.getByRole("dialog", { name: "Bass synth" });
    await check([[synth.locator(".preset").first(), preset]]);
    await synth.getByRole("button", { name: "Close the Bass synth" }).click();

    await app.getByRole("button", { name: "Edit the Kick sampler" }).click();
    const sampler = app.getByRole("dialog", { name: "Kick sampler" });
    await check([
      [sampler.locator(".dtoggle").first(), deviceButton],
      [sampler.locator('[data-param="start"] .wmark-tab'), 4, [2]],
      [sampler.locator('[data-param="end"] .wmark-tab'), 4, [3]],
      [sampler.locator('[data-param="loop_start"] .wmark-tab'), 4, [0, 1]],
    ]);
    await capture(sampler, info, "sampler-riso");
    await setTheme(app, "industrial");
    await capture(sampler, info, "sampler-industrial");
    await sampler.getByRole("button", { name: "Close the Kick sampler" }).click();

    await app.getByRole("button", { name: "Edit the Missing sampler" }).click();
    const missing = app.getByRole("dialog", { name: "Missing sampler" });
    await check([[missing.locator(".dbutton"), deviceButton]]);
    await missing.getByRole("button", { name: "Close the Missing sampler" }).click();

    const snapshot: MixerSnapshot = {
      generation: (await mock.view()).generation, revision: 0, routeInputs: [{ track: 0, from: [] }],
      mixer: {
        mode: "legacyDirect",
        tracks: [{ id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] }],
        sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 1, nextSendId: 1,
      },
      sources: [], effects: [], unsupported: { mute: "Unavailable", solo: "Unavailable", bypass: "Unavailable", detector: "Unavailable" },
    };
    await app.evaluate((state) => {
      const shell = (window as unknown as TauriWindow).__TAURI_INTERNALS__;
      const invoke = shell.invoke.bind(shell);
      shell.invoke = (command, args, options) =>
        command === "mixer_view" ? Promise.resolve(structuredClone(state)) : invoke(command, args, options);
    }, snapshot);
    await app.getByRole("button", { name: "Mixer", exact: true }).click();
    const mixer = app.getByRole("region", { name: "Mixer", exact: true });
    const swing = app.getByRole("slider", { name: "Swing", exact: true });
    await swing.press("Home");
    await expect(swing).toBeFocused();
    await check([[mixer.locator(".mx-fader-cap"), 3], [swing, 3]]);
    await app.getByRole("button", { name: "Mixer", exact: true }).click();

    await app.keyboard.press("ControlOrMeta+r");
    const dialog = app.getByRole("dialog", { name: "Export WAV" });
    await mock.eval("(m) => { m.queueDialog('/qa/out/radii.wav'); m.holdCommand('project_export'); }");
    try {
      await dialog.getByRole("button", { name: "Export…" }).click();
      await check([[dialog.getByRole("progressbar", { name: "Export progress" }), {
        riso: 1, "slate-system": 0, industrial: 0, taste: 2, luminous: 8, console: 2,
      }]]);
    } finally {
      await mock.eval("(m) => m.releaseCommand('project_export')");
    }
    await expect(dialog.getByRole("button", { name: "Done", exact: true })).toBeVisible();
  });
});
