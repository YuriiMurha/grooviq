import { gridCells, colourDistance, expect, grid, pixelsAt, project, soundsFor, test } from "./fixture";
import { at, canvas, lane, local, nextFrame, openRoll, settled, stats, tool, twoChannels, watchRollPress } from "./rollHelpers";

type Surface = "roll" | "lane";
type Counts = { callbacks: number; ms: number; nonzero: number };
type Rect = { x: number; y: number; width: number; height: number; ink: string };

declare global {
  interface Window {
    rollProbe: {
      sample: (duration: number) => Promise<Record<Surface, Counts> & {
        ms: number; frames: number; packets: number; counterAdvanced: boolean;
        silent: boolean; identified: Surface[]; clockStep: number;
      }>;
      draws: Record<Surface, number>;
      gridDraws: number;
      bars: Rect[];
      playhead: number | null;
      dpr: number | undefined;
    };
  }
}

const seed = { project: twoChannels([
  { id: 1, channel: 1, tick: 1440, length: 480, key: 60, velocity: 0.6 },
  { id: 2, channel: 1, tick: 2880, length: 480, key: 63, velocity: 0.8 },
]) };

test.use({ seed });

function installProbe(fallback: boolean) {
  const nativeFrame = window.requestAnimationFrame.bind(window);
  const surfaces = new WeakMap<FrameRequestCallback, Surface>();
  const identified = new Set<Surface>();
  let running: FrameRequestCallback | undefined;
  let counts: Record<Surface, Counts> | undefined;
  let packets = 0;
  let counter = 0n;
  let audiblePackets = 0;
  let clockStep = Infinity;
  const draws = { roll: 0, lane: 0 };
  const record = (surface: Surface) => {
    if (!running) return false;
    if (surfaces.get(running) === surface) return false;
    surfaces.set(running, surface);
    identified.add(surface);
    return true;
  };
  window.requestAnimationFrame = (callback) => nativeFrame((time) => {
    const surface = surfaces.get(callback);
    const sample = surface && counts?.[surface];
    const start = sample ? performance.now() : 0;
    running = callback;
    try {
      callback(time);
    } finally {
      running = undefined;
      if (sample) {
        const elapsed = performance.now() - start;
        sample.callbacks++;
        sample.ms += elapsed;
        if (elapsed > 0) sample.nonzero++;
      }
    }
  });

  // Wrap the existing mock's socket assignment in either init-script order. Count the exact
  // packets delivered to the UI's decoder; leave their playback flags, timestamps and data intact.
  const wrapSocket = (Socket: typeof WebSocket) => new Proxy(Socket, {
    construct(target, args: [string | URL, (string | string[])?]) {
      const socket: WebSocket = Reflect.construct(target, args);
      if (!String(args[0]).startsWith("ws://127.0.0.1:47999/")) return socket;
      const descriptor = Object.getOwnPropertyDescriptor(socket, "onmessage");
      if (!descriptor) throw new Error("Expected the fixture live socket");
      let receive = descriptor.value;
      Object.defineProperty(socket, "onmessage", {
        get: () => receive,
        set: (handler: WebSocket["onmessage"]) => {
          receive = handler && ((event: MessageEvent<ArrayBuffer>) => {
            const wire = new DataView(event.data);
            packets++;
            counter = wire.getBigUint64(12, true);
            if (wire.getUint8(0) !== 3 || wire.getUint8(1) !== 0 ||
                wire.getFloat32(4, true) !== 0 || wire.getFloat32(8, true) !== 0) audiblePackets++;
            handler.call(socket, event);
          });
        },
      });
      return socket;
    },
  });
  // When the fixture runs second it captures the native constructor before replacing it.
  let Socket = window.WebSocket;
  if (Socket.name === "MockWebSocket") Socket = wrapSocket(Socket);
  Object.defineProperty(window, "WebSocket", {
    get: () => Socket,
    set: (next: typeof WebSocket) => { Socket = wrapSocket(next); },
  });

  const context = HTMLCanvasElement.prototype.getContext;
  if (fallback) {
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
      if (type === "webgl2" && this.matches(".roll-canvas, .step-grid-canvas")) return null;
      return (context as (...a: unknown[]) => unknown).call(this, type, ...args);
    } as typeof context;
  }
  const fillRect = CanvasRenderingContext2D.prototype.fillRect;
  CanvasRenderingContext2D.prototype.fillRect = function (x, y, width, height) {
    if (this.canvas.classList.contains("roll-lane-canvas")) {
      if (width === 3 && height > 0) window.rollProbe.bars.push({ x, y, width, height, ink: String(this.fillStyle) });
      if (x === 0 && y === 0 && width > 3 && height === this.canvas.parentElement?.clientHeight) {
        record("lane");
        draws.lane++;
        window.rollProbe.bars = [];
      }
    } else if (this.canvas.classList.contains("roll-canvas") && this.canvas.height > 0) {
      const viewHeight = this.canvas.parentElement?.clientHeight;
      if (x === 0 && y === 0 && height === viewHeight && width > 2) {
        record("roll");
        draws.roll++;
        window.rollProbe.playhead = null;
      } else if (y === 0 && width === 2 && height === viewHeight) {
        window.rollProbe.playhead = x;
      }
    }
    fillRect.call(this, x, y, width, height);
  };
  const clearRect = CanvasRenderingContext2D.prototype.clearRect;
  CanvasRenderingContext2D.prototype.clearRect = function (x, y, width, height) {
    if (this.canvas.classList.contains("step-grid-canvas")) window.rollProbe.gridDraws++;
    clearRect.call(this, x, y, width, height);
  };
  const clear = WebGL2RenderingContext.prototype.clear;
  WebGL2RenderingContext.prototype.clear = function (mask) {
    if (this.canvas instanceof HTMLCanvasElement && this.canvas.classList.contains("step-grid-canvas")) {
      window.rollProbe.gridDraws++;
    }
    clear.call(this, mask);
  };
  const drawArrays = WebGL2RenderingContext.prototype.drawArrays;
  WebGL2RenderingContext.prototype.drawArrays = function (mode, first, count) {
    if (this.canvas instanceof HTMLCanvasElement && this.canvas.classList.contains("roll-canvas") && mode === this.TRIANGLES) {
      record("roll");
      draws.roll++;
      window.rollProbe.playhead = null;
    }
    drawArrays.call(this, mode, first, count);
  };
  const uniform4f = WebGL2RenderingContext.prototype.uniform4f;
  WebGL2RenderingContext.prototype.uniform4f = function (location, x, y, width, height) {
    if (this.canvas instanceof HTMLCanvasElement && this.canvas.classList.contains("roll-canvas") &&
        y === 0 && width === 2 && height === this.canvas.parentElement?.clientHeight) {
      window.rollProbe.playhead = x;
    }
    uniform4f.call(this, location, x, y, width, height);
  };
  const dpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
  Object.defineProperty(window, "devicePixelRatio", { get: () => window.rollProbe?.dpr ?? dpr?.get?.call(window) ?? dpr?.value ?? 1 });

  window.rollProbe = {
    draws, gridDraws: 0, bars: [], playhead: null, dpr: undefined,
    sample: async (duration) => {
      const start = performance.now();
      const startPackets = packets;
      const startCounter = counter;
      const startAudible = audiblePackets;
      const empty = (): Counts => ({ callbacks: 0, ms: 0, nonzero: 0 });
      const measured = { roll: empty(), lane: empty() };
      counts = measured;
      let frames = 0;
      // Independent sentinel keeps ticking even when both components go idle.
      await new Promise<void>((resolve) => {
        const sample = () => {
          frames++;
          let clock = performance.now();
          for (let i = 0; i < 128; i++) {
            const next = performance.now();
            if (next > clock) clockStep = Math.min(clockStep, next - clock);
            clock = next;
          }
          if (clock - start >= duration) resolve();
          else nativeFrame(sample);
        };
        nativeFrame(sample);
      });
      counts = undefined;
      return { ...measured, ms: performance.now() - start, frames, packets: packets - startPackets,
        counterAdvanced: counter > startCounter, silent: audiblePackets === startAudible,
        identified: [...identified].sort(), clockStep: Number.isFinite(clockStep) ? clockStep : 0 };
    },
  };
}

async function playheadTick(app: Parameters<typeof stats>[0]) {
  const x = await app.evaluate(() => window.rollProbe.playhead);
  if (x === null) return null;
  const { tickPx, scrollTick } = (await stats(app)).view;
  return Math.round((x + 1) / tickPx + scrollTick);
}

async function ready(page: Parameters<typeof openRoll>[0]) {
  await openRoll(page);
  await expect(lane(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.rollProbe.bars.length)).toBe(2);
}

for (const fallback of [false, true]) {
  test.describe(fallback ? "Canvas2D" : "default renderer", () => {
    test.beforeEach(async ({ page }) => { await page.addInitScript(installProbe, fallback); });

    test.describe("Song playhead", () => {
      const song = project(["Kick", "Snare"], { 1: [1, 7] }, { playMode: "song", nextId: 20 });
      song.pattern.swing = 0.5;
      song.patterns = [song.pattern, { ...song.pattern, id: 4, name: "Other", notes: [] }];
      const clip = (id: number, startTick: number, offsetTick: number, pattern = 0) => ({
        id, track: 3, name: "Take", startTick, muted: false,
        content: { type: "pattern" as const, pattern, offsetTick, lengthTicks: 960 },
      });
      song.arrangement = {
        tracks: [{ id: 3, name: "Track", color: 0, mute: false }],
        clips: [clip(5, 0, 0, 4), clip(6, 973, 260), clip(7, 2880, 330)], audioAssets: [], loopRegion: null,
      };
      test.use({ seed: { project: song, files: soundsFor(["Kick", "Snare"]) } });

      test("a Playlist edit updates both readers without redrawing the stopped editors", async ({ app, mock }) => {
        await expect(grid(app)).toBeVisible();
        await app.keyboard.press("F7");
        await expect(canvas(app)).toBeVisible();
        await app.keyboard.press("F5");
        const playlist = app.getByRole("region", { name: "Playlist", exact: true });
        await playlist.getByRole("button", { name: /^Selected playlist clip:/ }).click();
        await playlist.getByRole("option", { name: /973 ticks/ }).click();
        await settled(app);
        const counts = () => app.evaluate(() => [window.rollProbe.gridDraws, window.rollProbe.draws.roll]);
        const before = await counts();
        await playlist.getByRole("button", { name: "Mute selected clip", exact: true }).click();
        const unmute = playlist.getByRole("button", { name: "Unmute selected clip", exact: true });
        await expect(unmute).toBeEnabled();
        await nextFrame(app);
        expect(await counts()).toEqual(before);

        await mock.eval("m => { m.pauseLive(true); m.state.transport.playing = true; m.hold(1013); m.injectLive(true); }");
        await nextFrame(app);
        const visible = async () => {
          const cellPoint = await gridCells(app);
          const [a, b] = await pixelsAt(app, grid(app), [cellPoint(1, 1), cellPoint(1, 7)]);
          return [colourDistance(a, b) > 20, await app.evaluate(() => window.rollProbe.playhead !== null)];
        };
        expect(await visible()).toEqual([false, false]);
        await unmute.click();
        await expect.poll(visible).toEqual([true, true]);
      });

      test("the grid crosses gaps, flashes only audible starts and agrees with the extrapolated roll", async ({ app, mock }) => {
        await expect(grid(app)).toBeVisible();
        await app.keyboard.press("F7");
        await expect(canvas(app)).toBeVisible();
        await settled(app);
        await mock.eval("m => { m.pauseLive(true); m.state.transport.playing = true; }");
        const hold = async (position: number, seekId = 0) => {
          await mock.eval(`m => { m.hold(${position}); m.injectLive(true, "${seekId}"); }`);
          await nextFrame(app);
        };
        const rollTick = () => playheadTick(app);
        const column = async () => {
          const cellPoint = await gridCells(app);
          const [hit, reference, empty, outside] = await pixelsAt(app, grid(app),
            [cellPoint(0, 1), cellPoint(0, 7), cellPoint(1, 1), cellPoint(1, 7)]);
          return { flash: colourDistance(hit, reference) > 20, band: colourDistance(empty, outside) > 20 };
        };
        await hold(300); // Only the other pattern is in this part of the song.
        await expect.poll(column).toEqual({ flash: false, band: false });
        expect(await rollTick()).toBeNull();
        const draws = await app.evaluate(() => window.rollProbe.gridDraws);
        await hold(310);
        expect(await app.evaluate(() => window.rollProbe.gridDraws)).toBe(draws);

        // Source tick 260 is already inside step 1. Its swung onset is still ahead, at 300.
        await hold(1012);
        await expect.poll(column).toEqual({ flash: false, band: true });
        await hold(1013);
        await expect.poll(column).toEqual({ flash: true, band: true });
        // With packets held, the roll carries forward at most 250 ms (480 ticks at 120 BPM).
        await expect.poll(rollTick).toBe(780);
        await hold(1932);
        await expect.poll(rollTick).toBeNull();
        await hold(1933);
        await expect.poll(column).toEqual({ flash: false, band: false });

        await hold(2880); // This clip trims off the swung onset.
        await expect.poll(column).toEqual({ flash: false, band: true });
        await hold(1023, 1); // Seeking into the previous clip after the onset cannot replay it.
        await expect.poll(column).toEqual({ flash: false, band: true });
        await hold(1013, 2);
        await expect.poll(column).toEqual({ flash: true, band: true });
        await mock.eval("m => { m.state.transport.playing = false; m.injectLive(false); }");
        await expect.poll(column).toEqual({ flash: false, band: false });
        await expect.poll(rollTick).toBeNull();
      });
    });

    test.describe("with the shipping drawing-buffer lifetime", () => {
      const drum = project(["Kick"], { 1: [6] });
      const both = twoChannels([...seed.project.pattern.notes]);
      both.channels[1] = { ...drum.channels[0], id: 2 };
      both.pattern.notes.push({ ...drum.pattern.notes[0], id: 3, channel: 2 });
      test.use({ keepFrames: false, seed: { project: both, files: soundsFor(["Kick"]) } });

      test("idle roll and step grid keep their pixels after recomposition", async ({ app }) => {
        await app.keyboard.press("F7");
        await expect(canvas(app)).toBeVisible();
        await expect(grid(app)).toBeVisible();
        await settled(app);
        for (const surface of [canvas(app), grid(app)]) {
          const kind = await surface.evaluate((el: HTMLCanvasElement) => {
            const gl = el.getContext("webgl2");
            return gl ? { webgl2: gl.getContextAttributes()?.preserveDrawingBuffer } : { canvas2d: !!el.getContext("2d") };
          });
          expect(kind).toEqual(fallback ? { canvas2d: true } : { webgl2: true });
        }

        const draws = () => app.evaluate(() => [window.rollProbe.draws.roll, window.rollProbe.gridDraws]);
        const initial = await draws();
        expect(initial.every(count => count > 0)).toBe(true);
        await nextFrame(app);
        await nextFrame(app);
        expect(await draws()).toEqual(initial);

        const visibleInk = async (phase: string) => {
          const roll = await pixelsAt(app, canvas(app), [await local(app, 1680, 60), await local(app, 2160, 60)]);
          const cellPoint = await gridCells(app);
          const steps = await pixelsAt(app, grid(app), [cellPoint(1, 6), cellPoint(1, 7)]);
          expect.soft(colourDistance(roll[0], roll[1]), `${phase}: roll note ink`).toBeGreaterThan(35);
          expect.soft(colourDistance(steps[0], steps[1]), `${phase}: step ink`).toBeGreaterThan(35);
        };

        await visibleInk("idle");
        expect(await draws(), "screenshots leave both idle canvases unchanged").toEqual(initial);
        const settings = app.getByRole("dialog", { name: "Settings" });
        await app.getByRole("button", { name: /Silent \(QA mode\)/ }).click();
        await expect(settings).toBeVisible();
        await app.keyboard.press("Escape");
        await expect(settings).toBeHidden();
        await nextFrame(app);
        expect(await draws(), "the overlay recomposites without repainting either canvas").toEqual(initial);
        await visibleInk("after settings closed");
        expect(await draws()).toEqual(initial);

        const scroll = (await stats(app)).view.scrollTick;
        await canvas(app).hover();
        await app.mouse.wheel(40, 0);
        await expect.poll(async () => (await stats(app)).view.scrollTick).toBeGreaterThan(scroll);
        const [rollDraws, gridDraws] = await draws();
        expect(rollDraws).toBeGreaterThan(initial[0]);
        expect(gridDraws, "roll scrolling leaves the step grid idle").toBe(initial[1]);
        await visibleInk("after scrolling");
        expect((await draws())[1]).toBe(initial[1]);

        await app.setViewportSize({ width: 1120, height: 760 });
        await settled(app);
        await visibleInk("after resizing");
      });
    });

    test("stopped roll and velocity lane schedule no frames on unchanged live packets", async ({ app, browserName }) => {
      await ready(app);
      const renderer = (await stats(app)).renderer;
      if (fallback) expect(renderer).toBe("canvas2d");
      const before = await app.evaluate(() => ({ ...window.rollProbe.draws }));
      const result = await app.evaluate(() => window.rollProbe.sample(900));
      console.log(`roll idle (${browserName}, ${renderer}): ${JSON.stringify(result)}`);
      expect(result.identified).toEqual(["lane", "roll"]);
      expect(result.ms).toBeGreaterThanOrEqual(900);
      expect(result.frames).toBeGreaterThan(10);
      expect(result.packets).toBeGreaterThan(10);
      expect(result.counterAdvanced).toBe(true);
      expect(result.silent).toBe(true);
      expect(await app.evaluate(() => ({ ...window.rollProbe.draws }))).toEqual(before);
      expect({ roll: result.roll.callbacks, lane: result.lane.callbacks }).toEqual({ roll: 0, lane: 0 });
    });

    test("an idle roll and lane wake for selection, velocity, scroll, zoom, DPR and theme", async ({ app, mock }) => {
      await ready(app);
      const bars = () => app.evaluate(() => window.rollProbe.bars);
      const rollDraws = () => stats(app).then((value) => value.draws);
      const original = await bars();
      const beforeSelect = (await stats(app)).bufferBuilds;
      await tool(app, "Select").click();
      const note = await at(app, 1500, 60);
      await app.mouse.click(note.x, note.y);
      await expect.poll(async () => (await bars())[0]?.ink).not.toBe(original[0].ink);
      await expect.poll(async () => (await stats(app)).bufferBuilds).toBeGreaterThan(beforeSelect);

      const box = (await lane(app).boundingBox())!;
      await app.mouse.move(box.x + original[0].x + 1, box.y + 12);
      await app.mouse.down();
      await expect.poll(async () => (await bars())[0]?.y).toBeCloseTo(12, 0);
      expect(await mock.calls("notes_edit")).toHaveLength(0);
      await app.mouse.up();
      await expect.poll(async () => (await mock.calls("notes_edit")).length).toBe(1);
      await expect.poll(async () => (await bars())[0]?.y).toBeCloseTo(12, 0);

      const pointer = await watchRollPress(lane(app));
      await app.mouse.move(box.x + original[0].x + 1, box.y + 35);
      await app.mouse.down();
      await expect.poll(async () => (await bars())[0]?.y).toBeCloseTo(35, 0);
      await lane(app).dispatchEvent("pointercancel", { pointerId: await pointer() });
      await app.mouse.up();
      await expect.poll(async () => (await bars())[0]?.y).toBeCloseTo(12, 0);
      expect(await mock.calls("notes_edit")).toHaveLength(1);

      await canvas(app).dispatchEvent("wheel", { deltaX: 40 });
      await expect.poll(async () => (await bars())[0]?.x).toBeCloseTo(original[0].x - 40);
      const scrolled = (await stats(app)).view;
      await canvas(app).dispatchEvent("wheel", { deltaY: -120, ctrlKey: true });
      await expect.poll(async () => (await stats(app)).view.tickPx).toBeGreaterThan(scrolled.tickPx);
      const zoomed = (await stats(app)).view;
      await expect.poll(async () => (await bars())[0]?.x).toBeCloseTo((1440 - zoomed.scrollTick) * zoomed.tickPx);

      await app.evaluate(() => { window.rollProbe.dpr = 1.5; });
      for (const surface of [canvas(app), lane(app)]) {
        await expect.poll(() => surface.evaluate((el: HTMLCanvasElement) => el.width / el.clientWidth)).toBeCloseTo(1.5, 2);
      }
      await app.setViewportSize({ width: 1080, height: 720 });
      await settled(app);
      for (const surface of [canvas(app), lane(app)]) {
        await expect.poll(() => surface.evaluate((el: HTMLCanvasElement) => el.width / el.clientWidth)).toBeCloseTo(1.5, 2);
      }
      // The second bar can be outside the zoomed viewport after narrowing.
      // Rejoin the step axis before checking its unselected ink.
      await tool(app, "Align notes with steps").click();
      await expect.poll(async () => (await bars()).length).toBe(2);
      const themed = await bars();
      const beforeTheme = await rollDraws();
      await app.evaluate(() => { document.documentElement.dataset.theme = "taste"; });
      await expect.poll(async () => (await bars())[1]?.ink ?? themed[1].ink).not.toBe(themed[1].ink);
      await expect.poll(rollDraws).toBeGreaterThan(beforeTheme);
    });

    test("a roll and its lane draw loaded notes after a zero-size mount", async ({ app }) => {
      const hide = await app.addStyleTag({ content: ".panel-roll .roll { display: none; }" });
      const before = await app.evaluate(() => ({ ...window.rollProbe.draws }));
      await app.keyboard.press("F7");
      await expect(canvas(app)).toBeAttached();
      await expect(lane(app)).toBeAttached();
      await nextFrame(app);
      expect(await app.evaluate(() => ({ ...window.rollProbe.draws }))).toEqual(before);
      await hide.evaluate((el) => el.parentNode?.removeChild(el));
      await expect(canvas(app)).toBeVisible();
      await settled(app);
      await expect.poll(() => app.evaluate(() => window.rollProbe.bars.length)).toBe(2);
      expect((await stats(app)).draws).toBeGreaterThan(before.roll);
    });

    test("external and ordinary play wake the roll, stop clears it, and unmount cancels work", async ({ app, mock }) => {
      await ready(app);
      const getDraws = () => app.evaluate(() => ({ ...window.rollProbe.draws }));
      const getPlayhead = () => app.evaluate(() => window.rollProbe.playhead);
      const play = app.getByRole("button", { name: "Play", exact: true });
      const stop = app.getByRole("button", { name: "Stop", exact: true });
      const before = await getDraws();
      await mock.eval("(m) => { m.pauseLive(true); return m.injectLive(true); }");
      await expect(play).toHaveAttribute("aria-pressed", "true");
      // A single packet can reach the 250 ms limit in one paint. At 120 BPM that is 480 ticks.
      const rollTick = () => playheadTick(app);
      await expect.poll(rollTick).toBe(480);
      for (const tick of [960, 1920]) {
        await mock.eval(`m => { m.state.transport.playing = true; m.hold(${tick}); m.injectLive(true); }`);
        await expect.poll(rollTick).toBeGreaterThanOrEqual(tick);
      }
      expect((await getDraws()).roll).toBeGreaterThan(before.roll + 2);
      await mock.eval("m => { m.state.transport.playing = false; m.hold(null); m.injectLive(false); m.pauseLive(false); }");
      await expect(play).toHaveAttribute("aria-pressed", "false");
      await nextFrame(app);
      expect(await getPlayhead()).toBeNull();
      const stopped = await getDraws();
      const quiet = await app.evaluate(() => window.rollProbe.sample(170));
      expect(quiet.silent).toBe(true);
      expect({ roll: quiet.roll.callbacks, lane: quiet.lane.callbacks }).toEqual({ roll: 0, lane: 0 });
      expect(await getDraws()).toEqual(stopped);

      await play.click();
      await expect.poll(async () => (await getDraws()).roll).toBeGreaterThan(stopped.roll + 2);
      // Motion needs fresh packets once the single-frame extrapolation limit is reached.
      const first = await getPlayhead();
      expect(first).not.toBeNull();
      await expect.poll(async () => {
        const next = await getPlayhead();
        return next !== null && next !== first;
      }).toBe(true);
      expect((await getDraws()).lane).toBe(stopped.lane);
      await app.keyboard.press("F7");
      await expect(canvas(app)).toBeHidden();
      await expect(lane(app)).toBeHidden();
      const closed = await getDraws();
      const noLateWork = await app.evaluate(() => window.rollProbe.sample(170));
      expect(noLateWork.roll.callbacks).toBe(0);
      expect(noLateWork.lane.callbacks).toBe(0);
      expect(await getDraws()).toEqual(closed);
      await stop.click();
      await app.keyboard.press("F7");
      await expect(canvas(app)).toBeVisible();
      await expect.poll(async () => (await getDraws()).roll).toBeGreaterThan(closed.roll);
      await expect.poll(async () => (await getDraws()).lane).toBeGreaterThan(closed.lane);
    });
  });
}
