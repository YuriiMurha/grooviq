import { test, expect, position, project } from "./fixture";

interface Observation {
  ticks?: number;
  left?: number;
  right?: number;
  latency?: number;
  playing?: boolean;
}

type Surface = "position" | "meter";
type CallbackStats = { callbacks: number; ms: number; nonzero: number };
type IdleSample = Record<Surface, CallbackStats> & {
  ms: number; delivered: number; fps: number; packets: number;
  startCounter: number; counter: number; identified: Surface[];
};

declare global {
  interface Window {
    toolbarLive: {
      send: (observation?: Observation) => void;
      ready: () => boolean;
      disconnect: () => void;
      connections: () => number;
      observeToolbar: () => void;
      sampleIdle: (duration: number, observation?: Observation) => Promise<IdleSample>;
    };
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    // Replace the test bridge's live socket only. The real UI still receives and decodes packets.
    const sockets: Socket[] = [];
    let counter = 0;
    class Socket {
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      open = false;

      constructor() {
        sockets.push(this);
        setTimeout(() => { this.open = true; this.onopen?.(); }, 0);
      }

      close() {
        this.open = false;
        this.onclose?.();
      }
    }
    Object.defineProperty(window, "WebSocket", { configurable: true, get: () => Socket, set: () => {} });
    const send = ({ ticks = 0, left = 0, right = 0, latency = 0, playing = false }: Observation = {}) => {
      const socket = sockets.at(-1);
      if (!socket?.open || !socket.onmessage) throw new Error("Toolbar live stream is not connected");
      const data = new ArrayBuffer(48);
      const wire = new DataView(data);
      wire.setUint8(0, 3);
      wire.setUint8(1, playing ? 1 : 0);
      wire.setFloat32(4, left, true);
      wire.setFloat32(8, right, true);
      counter += 768;
      wire.setBigUint64(12, BigInt(counter), true);
      wire.setUint32(28, latency, true);
      wire.setBigUint64(32, BigInt(ticks), true);
      socket.onmessage(new MessageEvent("message", { data }));
    };

    const nativeFrame = window.requestAnimationFrame.bind(window);
    const surfaces = new WeakMap<FrameRequestCallback, Surface>();
    const identified = new Set<Surface>();
    const stats = (): CallbackStats => ({ callbacks: 0, ms: 0, nonzero: 0 });
    let counts: Record<Surface, ReturnType<typeof stats>> | undefined;
    let running: FrameRequestCallback | undefined;
    const identify = (surface: Surface) => {
      if (!running) return;
      surfaces.set(running, surface);
      identified.add(surface);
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

    window.toolbarLive = {
      send,
      ready: () => sockets.at(-1)?.open ?? false,
      disconnect: () => sockets.at(-1)?.close(),
      connections: () => sockets.length,
      observeToolbar: () => {
        const label = document.querySelector(".position-value [hidden]");
        const bar = document.querySelector(".meter-bar");
        if (!label || !bar) throw new Error("Toolbar surfaces are missing");
        const content = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!;
        Object.defineProperty(label, "textContent", {
          get: () => content.get!.call(label),
          set: (value: string) => {
            identify("position");
            content.set!.call(label, value);
          },
        });
        const toggle = bar.classList.toggle.bind(bar.classList);
        bar.classList.toggle = (name, force) => {
          if (name === "clip") identify("meter");
          return toggle(name, force);
        };
      },
      sampleIdle: async (duration, observation) => {
        const startCounter = counter;
        const start = performance.now();
        let delivered = 0;
        counts = { position: stats(), meter: stats() };
        const timer = setInterval(() => send(observation), 16);
        // Keep the frame sampler outside the component instrumentation.
        await new Promise<void>((resolve) => {
          const sample = () => {
            delivered++;
            if (performance.now() - start >= duration) resolve();
            else nativeFrame(sample);
          };
          nativeFrame(sample);
        });
        clearInterval(timer);
        const ms = performance.now() - start;
        const result = {
          ms, delivered, fps: 1000 * delivered / ms, packets: (counter - startCounter) / 768,
          startCounter, counter, identified: [...identified].sort(), ...counts,
        };
        counts = undefined;
        return result;
      },
    };
  });
});

test("unchanged stopped toolbar stays idle while silent live packets arrive", async ({ app, browserName }) => {
  const meter = app.getByRole("img", { name: "Master level meter" });
  await expect.poll(() => app.evaluate(() => window.toolbarLive.ready())).toBe(true);
  await app.evaluate(() => {
    window.toolbarLive.observeToolbar();
    // Identify the playback frame callback before returning to stopped packets.
    window.toolbarLive.send({ ticks: 960, left: 1.2, playing: true });
  });
  await expect(position(app)).toHaveText("1.2.01");
  await expect(meter.locator(".meter-bar").first()).toHaveClass(/clip/);
  const widths = () => meter.locator(".meter-bar").evaluateAll((bars) => bars.map((bar) => bar.getBoundingClientRect().width));
  await app.evaluate(() => window.toolbarLive.send());
  await expect(position(app)).toHaveText("1.1.01");
  await expect.poll(widths).toEqual([0, 0]);

  const result = await app.evaluate(() => window.toolbarLive.sampleIdle(900));
  console.log(`toolbar idle (${browserName}): ${JSON.stringify(result)}`);
  expect(result.identified).toEqual(["meter", "position"]);
  expect(result.ms).toBeGreaterThanOrEqual(900);
  expect(result.delivered).toBeGreaterThan(10);
  expect(result.packets).toBeGreaterThan(10);
  expect(result.counter).toBeGreaterThan(result.startCounter);
  await expect(position(app)).toHaveText("1.1.01");
  expect(await widths()).toEqual([0, 0]);
  expect({ position: result.position.callbacks, meter: result.meter.callbacks }).toEqual({ position: 0, meter: 0 });

  await app.evaluate(() => window.toolbarLive.send({ left: 1.2, right: 0.0007 }));
  await expect(meter.locator(".meter-bar").first()).toHaveClass(/clip/);
  const stable = await app.evaluate(() => window.toolbarLive.sampleIdle(450, { left: 1.4, right: 0.0005 }));
  expect(stable.packets).toBeGreaterThan(5);
  expect(stable.meter.callbacks).toBe(0);
  expect((await widths())[1]).toBe(0);
});

test.describe("generated observations", () => {
  test.use({ seed: { project: project([]) } });

  test("Mixer Master keeps peaks between paints and leaves closed-panel clips behind", async ({ app, mock }) => {
    await expect.poll(() => app.evaluate(() => window.toolbarLive.ready())).toBe(true);
    await app.evaluate(generation => {
      const { __TAURI_INTERNALS__: shell } = window as unknown as {
        __TAURI_INTERNALS__: { invoke: (cmd: string, ...args: unknown[]) => Promise<unknown> };
      };
      const invoke = shell.invoke.bind(shell);
      shell.invoke = async (cmd, ...args) => cmd === "mixer_view" ? {
        generation, revision: 0, routeInputs: [{ track: 0, from: [] }], sources: [], effects: [], unsupported: {},
        mixer: {
          mode: "legacyDirect", sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 1, nextSendId: 1,
          tracks: [{ id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] }],
        },
      } : invoke(cmd, ...args);
    }, (await mock.view()).generation);
    const toggle = app.getByRole("button", { name: "Mixer", exact: true });
    const meter = app.getByRole("img", { name: "Master meter", exact: true });
    const clear = app.getByRole("button", { name: "Clear Master clip" });
    await toggle.click();
    await expect(meter).toBeVisible();
    const heights = await meter.evaluate(async el => {
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const read = () => Array.from(el.children, bar => bar.getBoundingClientRect().height);
      await frame();
      window.toolbarLive.send({ playing: true, left: 1.2 });
      window.toolbarLive.send({ playing: true, right: 0.1 });
      window.toolbarLive.send({ playing: true });
      await frame();
      const peak = read();
      await frame();
      return { peak, quiet: read() };
    });
    expect(heights.peak[0]).toBeGreaterThan(0);
    expect(heights.peak[1] / heights.peak[0]).toBeCloseTo(2 / 3, 2);
    expect(heights.quiet).toEqual([0, 0]);
    await clear.press("Enter");
    await expect(clear).toHaveCount(0);
    await app.evaluate(() => {
      // Simulate a hidden window with the panel still mounted and no intervening paint.
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      try {
        window.toolbarLive.send({ playing: true, right: 1.5 });
        window.toolbarLive.send({ playing: true });
      } finally {
        Reflect.deleteProperty(document, "hidden");
      }
    });
    await expect(clear).toBeEnabled();
    await clear.press("Enter");
    await expect(clear).toHaveCount(0);
    await toggle.click();
    await expect(meter).toHaveCount(0);
    await app.evaluate(() => window.toolbarLive.send({ playing: true, right: 1.5 }));
    await toggle.click();
    await expect(meter).toBeVisible();
    await expect(app.getByRole("button", { name: "Master has not clipped" })).toBeDisabled();
  });

  test("delayed peaks paint and expire without packets and reconnect clears the meter", async ({ app }) => {
    const bars = app.getByRole("img", { name: "Master level meter" }).locator(".meter-bar");
    const widths = () => bars.evaluateAll((elements) => elements.map((bar) => bar.getBoundingClientRect().width));
    await expect.poll(() => app.evaluate(() => window.toolbarLive.ready())).toBe(true);

    await app.evaluate(() => window.toolbarLive.send({ ticks: 9600, left: 1.2, right: 0.01, latency: 24000 }));
    // The seek is stopped, but moves independently of the delayed meter.
    await expect(position(app)).toHaveText("3.2.01", { timeout: 400 });
    expect(await widths()).toEqual([0, 0]);
    await expect(bars.first()).toHaveClass(/clip/, { timeout: 950 });
    const shown = await widths();
    expect(shown[0]).toBeGreaterThan(shown[1]);
    expect(shown[1]).toBeGreaterThan(0);
    await expect.poll(widths, { timeout: 2200 }).toEqual([0, 0]);
    await expect(bars.first()).not.toHaveClass(/clip/);

    await app.evaluate(() => window.toolbarLive.send({ ticks: 9600 }));
    await expect(position(app)).toHaveText("3.3.01");

    await app.evaluate(() => window.toolbarLive.send({ ticks: 12000, left: 1.2, right: 1.2, playing: true }));
    await expect(bars.first()).toHaveClass(/clip/);
    await expect(app.getByRole("button", { name: "Play", exact: true })).toHaveAttribute("aria-pressed", "true");
    await app.evaluate(() => window.toolbarLive.send({ ticks: 12000, left: 0.7, right: 1.8 }));
    await expect(app.getByRole("button", { name: "Play", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(bars.first()).not.toHaveClass(/clip/);
    expect((await widths())[0]).toBeGreaterThan(0);

    await app.evaluate(() => window.toolbarLive.disconnect());
    await expect.poll(widths).toEqual([0, 0]);
    await expect(position(app)).toHaveText("4.1.03");
    await expect.poll(() => app.evaluate(() => window.toolbarLive.connections())).toBe(2);
    await expect.poll(() => app.evaluate(() => window.toolbarLive.ready())).toBe(true);
    await app.evaluate(() => window.toolbarLive.send({ ticks: 14000, left: 1.2, latency: 14400 }));
    expect(await widths()).toEqual([0, 0]);
    await expect(bars.first()).toHaveClass(/clip/);
  });

  test("the visible timer follows the accessible position across a change of bar width", async ({ app }) => {
    await expect.poll(() => app.evaluate(() => window.toolbarLive.ready())).toBe(true);
    const timer = position(app);
    const show = async (ticks: number, value: string) => {
      await app.evaluate(ticks => window.toolbarLive.send({ ticks }), ticks);
      await expect(timer).toHaveAccessibleName(`Position ${value}`);
      const slots = await timer.locator(".position-digit").evaluateAll(digits => digits.map(digit => {
        const transform = new DOMMatrixReadOnly(getComputedStyle(digit).transform);
        return Math.abs(transform.m42) / digit.getBoundingClientRect().height;
      }));
      expect(slots, `painted digits for ${value}`).toEqual(Array.from(value.replaceAll(".", ""), Number));
    };
    await show(0, "1.1.01");
    await show(8 * 3840, "9.1.01");
    await show(9 * 3840, "10.1.01");
    await show(9999 * 3840, "10000.1.01");
    const box = (await timer.boundingBox())!;
    const output = (await app.locator(".toolbar-audio").boundingBox())!;
    expect(box.x + box.width).toBeLessThan(output.x);
    await show(0, "1.1.01");

    // A real text reference in the same slot catches a wrong glyph strip even
    // when the translation distances and accessible name are correct.
    const picture = await timer.screenshot({ scale: "css" });
    await timer.locator(".position-digits").evaluate(display => {
      display.replaceChildren(...Array.from("1.1.01", glyph => {
        const span = document.createElement("span");
        span.textContent = glyph;
        return span;
      }));
    });
    expect((await timer.screenshot({ scale: "css" })).equals(picture)).toBe(true);
  });

  test("tempo and signature changes update a stopped position without another live packet", async ({ app }) => {
    await expect.poll(() => app.evaluate(() => window.toolbarLive.ready())).toBe(true);
    await app.evaluate(() => window.toolbarLive.send({ ticks: 9600, latency: 24000 }));
    await expect(position(app)).toHaveText("3.2.01");
    const tempo = app.getByRole("textbox", { name: "BPM" });
    await tempo.fill("90");
    await tempo.press("Enter");
    await expect(position(app)).toHaveText("3.2.02");
    await app.getByRole("button", { name: /^Beats per bar:/ }).click();
    await app.getByRole("listbox", { name: "Beats per bar" }).getByRole("option", { name: "3", exact: true }).click();
    await expect(position(app)).toHaveText("4.1.02");
  });
});
