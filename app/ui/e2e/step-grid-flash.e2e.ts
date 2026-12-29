// What the playhead's column costs: a hit draws only while its flash changes and uploads no cells,
// and repainting just the columns it touches leaves the same pixels as repainting the whole grid.
// And when a hit flashes: only while it is heard.
import type { Page } from "@playwright/test";
import { gridCells, colourDistance, expect, grid, pixelsAt, project, soundsFor, test } from "./fixture";
import { choosePickerOption } from "./listPickerHelpers";
import { nextFrame } from "./rollHelpers";
import { contrastRatio } from "../src/theme/contrast";
import { THEME_PREFERENCE_KEY } from "../src/theme/preference";

const beat = project(["Kick", "Bass", "Snare"], { 1: [4, 8, 13], 3: [4, 12, 13] });
Object.assign(beat.channels[1], { kind: "synth", sample: null, preset: "Init" });
beat.pattern.notes.push(
  { id: 10, channel: 2, tick: 480, length: 960, key: 60, velocity: 1 },
  { id: 11, channel: 2, tick: 2400, length: 720, key: 64, velocity: 1 },
);
// At 125 % the edges of most columns fall between device pixels.
test.use({ seed: { project: beat, files: soundsFor(["Kick", "Snare"]) }, deviceScaleFactor: 1.25 });

type ProbedWindow = Window & {
  flashProbe: { draws: number; uploads: number };
  __grooviqMock: { hold: (tick: number) => void; injectLive: (playing: boolean) => void };
};

const counts = (page: Page) => page.evaluate(() => ({ ...(window as unknown as ProbedWindow).flashProbe }));

/** Moves the heard position through `ticks`. Returns the draws each one took over two frames. */
const playThrough = (page: Page, ticks: number[]) => page.evaluate(async (ticks) => {
  const { flashProbe, __grooviqMock: mock } = window as unknown as ProbedWindow;
  const draws: number[] = [];
  for (const tick of ticks) {
    const before = flashProbe.draws;
    mock.hold(tick);
    mock.injectLive(true);
    for (let frame = 0; frame < 2; frame++) await new Promise((resolve) => requestAnimationFrame(resolve));
    draws.push(flashProbe.draws - before);
  }
  return draws;
}, ticks);

/** Repaints the whole grid. Returns the largest change that makes to a colour channel along rows of
 * pixels through the steps and the gaps between them, where a leftover column would show. The rounded
 * corners are left out: Chromium's 2D canvas smooths a curve a little differently under a clip. */
const fullRepaintChanges = (page: Page) => grid(page).evaluate(async (canvas: HTMLCanvasElement) => {
  const copy = document.createElement("canvas");
  copy.width = canvas.width;
  copy.height = canvas.height;
  const context = copy.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("no 2D context");
  const pitch = (canvas.clientHeight - 8) / 3;
  const rows = [0.5, 1, 1.5, 2, 2.5].map(row => Math.floor((4 + row * pitch) * canvas.height / canvas.clientHeight));
  const read = () => {
    context.fillRect(0, 0, copy.width, copy.height);
    context.drawImage(canvas, 0, 0);
    return rows.flatMap((y) => Array.from(context.getImageData(0, y, copy.width, 1).data));
  };
  const before = read();
  // A cancelled press rebuilds the scene without changing it.
  canvas.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true }));
  for (let frame = 0; frame < 2; frame++) await new Promise((resolve) => requestAnimationFrame(resolve));
  return read().reduce((most, value, i) => Math.max(most, Math.abs(value - before[i])), 0);
});

for (const backend of ["webgl2", "canvas2d"] as const) {
  test.describe(backend, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((useGL) => {
        const probe = { draws: 0, uploads: 0 };
        Object.assign(window, { flashProbe: probe });
        const isGrid = (canvas: unknown) => canvas instanceof HTMLCanvasElement && canvas.matches(".step-grid-canvas");
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, options?: unknown) {
          return kind === "webgl2" && !useGL && isGrid(this) ? null : get.call(this, kind, options);
        } as typeof get;
        const count = (prototype: object, method: string, key: keyof typeof probe) => {
          const methods = prototype as Record<string, (...args: unknown[]) => unknown>;
          const original = methods[method];
          methods[method] = function (this: { canvas: unknown }, ...args) {
            if (isGrid(this.canvas)) probe[key]++;
            return original.apply(this, args);
          };
        };
        count(WebGL2RenderingContext.prototype, "clear", "draws");
        count(CanvasRenderingContext2D.prototype, "clearRect", "draws");
        count(WebGL2RenderingContext.prototype, "bufferData", "uploads");
        count(WebGL2RenderingContext.prototype, "bufferSubData", "uploads");
      }, backend === "webgl2");
    });

    test.describe("quiet hits", () => {
      const names = ["Kick", "Snare", "Hat"];
      const pattern = project(names, { 1: [8], 3: [1, 5, 8] });
      pattern.channels[0].mute = true;
      for (const step of [1, 5]) pattern.pattern.notes.push({ channel: 1, tick: step * 240, velocity: 0 });
      test.use({ seed: { project: pattern, files: soundsFor(names) } });
      test.beforeEach(async ({ page }) => {
        // Slate has the smallest margin between a quiet hit and an empty step.
        await page.addInitScript(key => localStorage.setItem(key, "slate-system"), THEME_PREFERENCE_KEY);
      });

      test("the playhead keeps a muted hit distinct from both empty shades without flashing its fill", async ({ app, mock }) => {
        await mock.eval("(m) => { m.pauseLive(true); m.state.transport.playing = true; }");
        await playThrough(app, [0]);
        expect((await counts(app)).uploads > 0).toBe(backend === "webgl2");
        const at = await gridCells(app);
        const [fill] = await pixelsAt(app, grid(app), [at(0, 8)]);
        for (const step of [1, 5]) {
          await playThrough(app, [step * 240]);
          const [face, empty] = (await pixelsAt(app, grid(app), [at(0, step), at(1, step)]))
            .map(([r, g, b]) => [r / 255, g / 255, b / 255] as const);
          // Compare against black to keep the direction. A darker hit could also pass a symmetric ratio.
          const black = [0, 0, 0] as const;
          expect(contrastRatio(face, black) / contrastRatio(empty, black)).toBeGreaterThanOrEqual(1.25);
        }
        await playThrough(app, [8 * 240]);
        const [underPlayhead] = await pixelsAt(app, grid(app), [at(0, 8)]);
        expect(underPlayhead).toEqual(fill);
      });
    });

    test("a hit draws while it flashes, then the column rests", async ({ app, mock }) => {
      await mock.eval("(m) => { m.pauseLive(true); m.state.transport.playing = true; }");
      await playThrough(app, [3 * 240]);
      const { uploads } = await counts(app);
      expect(uploads > 0, "the probe sees the renderer under test").toBe(backend === "webgl2");

      expect(await playThrough(app, [960, 1000, 1080, 1170, 1180, 1199]), "step 5 has hits").toEqual([1, 1, 1, 1, 0, 0]);
      expect(await playThrough(app, [1200, 1210, 1320, 1439]), "step 6 has none").toEqual([1, 0, 0, 0]);

      // Reduced motion holds one level, also when it is switched on during a flash.
      expect(await playThrough(app, [1920]), "step 9 has a hit").toEqual([1]);
      const flashing = await counts(app);
      await app.emulateMedia({ reducedMotion: "reduce" });
      await playThrough(app, [1960, 2040, 2159]);
      expect((await counts(app)).draws, "one draw for the new level").toBe(flashing.draws + 1);
      expect(await playThrough(app, [2880, 2900, 3000, 3119]), "step 13 has a hit").toEqual([1, 0, 0, 0]);

      // Stop during a flash.
      await app.emulateMedia({ reducedMotion: "no-preference" });
      await playThrough(app, [2900]);
      const playing = await counts(app);
      await mock.eval("(m) => { m.state.transport.playing = false; m.injectLive(false); }");
      await app.evaluate(async () => {
        for (let frame = 0; frame < 8; frame++) await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(await counts(app), "Stop clears the column in one draw, and no cell was uploaded").toEqual({ draws: playing.draws + 1, uploads });
    });

    test("a hit flashes only while it is heard", async ({ app, mock }) => {
      await mock.eval("(m) => { m.pauseLive(true); m.state.transport.playing = true; }");
      /** Which rows of step 14 are lighter than elsewhere: the two hits, and the roll row's well. */
      const lighter = async () => {
        const cellPoint = await gridCells(app);
        const pixels = await pixelsAt(app, grid(app), [0, 2, 1].flatMap((row) => [cellPoint(row, 13), cellPoint(row, row === 1 ? 8 : 4)]));
        const [kick, snare, column] = [0, 2, 4].map((i) => colourDistance(pixels[i], pixels[i + 1]) > 20);
        return { kick, snare, column };
      };
      const toggle = (name: string) => app.getByRole("button", { name, exact: true }).click();
      const step = 13 * 240;
      await playThrough(app, [step + 30]);
      await expect.poll(lighter, "on time without swing").toEqual({ kick: true, snare: true, column: true });

      // Each change shows at once, with the position standing still.
      const swing = app.getByRole("slider", { name: "Swing" });
      await swing.fill("50");
      await swing.blur();
      await expect.poll(lighter, "half swing plays it 60 ticks late").toEqual({ kick: false, snare: false, column: true });
      expect(await playThrough(app, [step, step + 59, step + 60, step + 84])).toEqual([0, 0, 1, 1]);
      await expect.poll(lighter, "from then on it flashes").toEqual({ kick: true, snare: true, column: true });

      await toggle("Mute Kick");
      await expect.poll(lighter, "a muted channel").toEqual({ kick: false, snare: true, column: true });
      await toggle("Solo Kick");
      await expect.poll(lighter, "a muted solo silences the rest too").toEqual({ kick: false, snare: false, column: true });
      expect(await playThrough(app, [2880, 2940, step, step + 60, step + 84]), "one draw a step").toEqual([1, 0, 1, 0, 0]);
      await toggle("Mute Kick");
      await expect.poll(lighter, "the solo").toEqual({ kick: true, snare: false, column: true });
      await toggle("Solo Kick");
      await expect.poll(lighter, "both again").toEqual({ kick: true, snare: true, column: true });

      await choosePickerOption(app, "Playback mode", "Song");
      await expect.poll(lighter, "no clip in Song mode").toEqual({ kick: false, snare: false, column: false });
      expect(await playThrough(app, [2880, 2940, step, step + 60, step + 84]), "no draws in a gap").toEqual([0, 0, 0, 0, 0]);
      await choosePickerOption(app, "Playback mode", "Pattern");
      await expect.poll(lighter, "Pattern mode").toEqual({ kick: true, snare: true, column: true });
    });

    test("a Mixer mute stops just its row flashing while the pattern plays", async ({ app, mock }) => {
      // Only the accepted native view changes stepAudible. Rack mute and solo stay untouched.
      await app.evaluate(generation => {
        type Invoke = (cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown>;
        const shell = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__;
        const invoke = shell.invoke.bind(shell);
        const master = { id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] };
        const bus = { ...master, id: 1, name: "Kick bus", output: 0 };
        let revision = 0;
        const state = () => structuredClone({
          generation, revision, routeInputs: [{ track: 0, from: [1] }, { track: 1, from: [] }],
          mixer: { mode: "routed", tracks: [master, bus], sends: [], sidechains: [],
            sources: [{ source: { channel: 1 }, destination: 1 }], nextTrackId: 2, nextInsertId: 1, nextSendId: 1 },
          sources: [{ source: { channel: 1 }, name: "Kick", instrument: "sampler" }], effects: [], unsupported: {},
        });
        shell.invoke = async (cmd, args, options) => {
          if (cmd === "mixer_view") return state();
          if (cmd === "mixer_meter") return null;
          if (cmd === "mixer_edit") {
            const request = JSON.parse(String(args?.requestJson));
            if (request.generation !== generation || request.revision !== revision ||
                request.edit.kind !== "setTrackMute" || request.edit.track !== 1) throw Error("Unexpected mixer edit");
            bus.mute = request.edit.mute;
            revision++;
            return { status: "applied", changed: true, createdIds: [], message: null, state: state() };
          }
          const reply = await invoke(cmd, args, options);
          if (cmd === "project_view") (reply as { channels: { stepAudible: boolean }[] }).channels[0].stepAudible = !bus.mute;
          return reply;
        };
      }, (await mock.view()).generation);
      await mock.eval("(m) => { m.pauseLive(true); m.state.transport.playing = true; }");
      await playThrough(app, [13 * 240 + 30]);
      const mixer = app.getByRole("button", { name: "Mixer", exact: true });
      await mixer.click();
      const mute = app.getByRole("button", { name: "Mute Kick bus", exact: true });
      const flashing = async () => {
        const at = await gridCells(app);
        const pixels = await pixelsAt(app, grid(app), [0, 2].flatMap(row => [at(row, 13), at(row, 4)]));
        return [0, 2].map(i => colourDistance(pixels[i], pixels[i + 1]) > 20);
      };
      await expect.poll(flashing).toEqual([true, true]);
      const reads = (await mock.calls("project_view")).length;
      await mute.click();
      await expect.poll(flashing).toEqual([false, true]);
      await mixer.click();
      await expect.poll(flashing).toEqual([false, true]);
      await mixer.click();
      await mute.click();
      await expect.poll(flashing).toEqual([true, true]);
      expect(await mock.calls("project_view")).toHaveLength(reads + 2);
    });

    test("the playhead leaves no trace where it has been", async ({ app, mock }) => {
      await grid(app).focus();
      await mock.eval("(m) => { m.pauseLive(true); m.state.transport.playing = true; }");
      await playThrough(app, [15 * 240]);
      const steps = Array.from({ length: 16 }, (_, step) => step * 240);
      expect(await playThrough(app, steps), "one draw a step").toEqual(steps.map(() => 1));
      // Two levels allow for rounding.
      expect(await fullRepaintChanges(app), "after sixteen steps").toBeLessThanOrEqual(2);
      await playThrough(app, [2 * 240, 11 * 240, 4 * 240]);
      expect(await fullRepaintChanges(app), "after jumping back and forth").toBeLessThanOrEqual(2);
      await mock.eval("(m) => { m.state.transport.playing = false; m.injectLive(false); }");
      await nextFrame(app);
      expect(await fullRepaintChanges(app), "after Stop").toBeLessThanOrEqual(2);
    });
  });
}
