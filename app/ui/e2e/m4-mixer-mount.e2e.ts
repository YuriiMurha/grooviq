import type { Page } from "@playwright/test";
import type { MixerSnapshot } from "../src/api/mixer";
import { contrastRatio } from "../src/theme/contrast";
import { THEME_PREFERENCE_KEY } from "../src/theme/preference";
import { expect, project, soundsFor, test, workspaceReady } from "./fixture";

test.use({ seed: { project: project(["Kick"]), files: soundsFor(["Kick"]) } });

type MeterSample = { elapsed: number; frames: number; polls: number; draws: number; drawMs: number; attributed: number };

declare global {
  interface Window {
    mixerMeterProbe: {
      peaks: readonly [number, number] | null;
      sample(): Promise<MeterSample>;
    };
  }
}

async function installMixerFixture(app: Page, snapshot: MixerSnapshot, meterTrack?: number) {
  // Extend this generated App test's IPC stand-in without changing the shared framework.
  await app.evaluate(({ state, meterTrack }) => {
    const windowWithFixture = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
      __grooviqMock: { calls: { cmd: string; args: Record<string, unknown>; at: number }[] };
    };
    const shell = windowWithFixture.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    let frames = 0;
    let polls = 0;
    const raf = window.requestAnimationFrame.bind(window);
    const toggle = DOMTokenList.prototype.toggle;
    const meterDraws = new Set<FrameRequestCallback>();
    let active: FrameRequestCallback | null = null;
    let draws = 0;
    let drawMs = 0;
    if (meterTrack !== undefined) {
      DOMTokenList.prototype.toggle = function (token, force) {
        if (active && token === "clip" && !meterDraws.has(active)
          && this === document.querySelector(".mx-meter-bar")?.classList) {
          meterDraws.add(active);
        }
        return force === undefined ? toggle.call(this, token) : toggle.call(this, token, force);
      };
      window.requestAnimationFrame = (callback) => raf((time) => {
        const start = performance.now();
        active = callback;
        try {
          callback(time);
        } finally {
          active = null;
          if (meterDraws.has(callback)) {
            draws++;
            drawMs += performance.now() - start;
          }
        }
      });
    }
    window.mixerMeterProbe = {
      peaks: [0, 0],
      sample: () => new Promise(resolve => {
        const start = performance.now();
        const initial = { polls, draws, drawMs };
        let sentinel = 0;
        let frame = raf(function count() {
          sentinel++;
          frame = raf(count);
        });
        setTimeout(() => {
          cancelAnimationFrame(frame);
          resolve({ elapsed: performance.now() - start, frames: sentinel, polls: polls - initial.polls,
            draws: draws - initial.draws, drawMs: drawMs - initial.drawMs, attributed: meterDraws.size });
        }, 900);
      }),
    };
    shell.invoke = (command, args, options) => {
      if (command !== "mixer_view" && (command !== "mixer_meter" || meterTrack === undefined)) return invoke(command, args, options);
      windowWithFixture.__grooviqMock.calls.push({ cmd: command, args: args ?? {}, at: performance.now() });
      if (command === "mixer_view") return Promise.resolve(structuredClone(state));
      const tracks = args?.tracks;
      if (args?.generation !== state.generation || args.revision !== state.revision
        || !Array.isArray(tracks) || tracks.length !== 1 || tracks[0] !== meterTrack) return Promise.resolve(null);
      polls++;
      const { peaks } = window.mixerMeterProbe;
      if (!peaks) return Promise.resolve(null);
      frames += 64;
      return Promise.resolve({
        generation: state.generation, revision: state.revision, mixRevision: "1", frames: String(frames),
        tracks: [{ track: meterTrack, peak: peaks, clipFrame: peaks[0] >= 1 ? "64" : null }],
      });
    };
  }, { state: snapshot, meterTrack });
}

test("Master LR text meets AA contrast in Slate System and Console", async ({ app, mock }) => {
  const master = { id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] };
  for (const theme of ["slate-system", "console"]) {
    await app.evaluate(({ key, theme }) => localStorage.setItem(key, theme), { key: THEME_PREFERENCE_KEY, theme });
    await app.reload();
    await workspaceReady(app);
    await expect(app.locator("html")).toHaveAttribute("data-theme", theme);
    await installMixerFixture(app, {
      generation: (await mock.view()).generation, revision: 1,
      routeInputs: [{ track: 0, from: [7] }, { track: 7, from: [] }],
      mixer: {
        mode: "routed", tracks: [master, { ...master, id: 7, name: "Drum bus", output: 0 }],
        sends: [], sidechains: [], sources: [], nextTrackId: 8, nextInsertId: 1, nextSendId: 1,
      },
      sources: [], effects: [], unsupported: {},
    });
    await app.getByRole("button", { name: "Mixer", exact: true }).click();
    const strip = app.getByRole("region", { name: "Master", exact: true });
    const label = strip.getByText("LR", { exact: true });
    await expect(label).toBeInViewport();

    const { foreground, background } = await label.evaluate((element) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("Mixer text contrast needs a 2D canvas");
      const paint = (value: string) => {
        context.fillStyle = "transparent";
        context.fillStyle = value;
        context.fillRect(0, 0, 1, 1);
      };
      const opaqueRgb = () => {
        const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
        if (alpha !== 255) throw new Error("Expected opaque Mixer text and backing colors");
        return [red / 255, green / 255, blue / 255] as const;
      };

      // The browser normalizes the strip's color-mix and composites the label's backing layers.
      const backgrounds: string[] = [];
      const strip = element.closest(".mx-strip");
      if (!strip) throw new Error("Expected a Mixer strip behind the LR label");
      for (let layer: Element | null = element; layer; layer = layer.parentElement) {
        const style = getComputedStyle(layer);
        if (style.backgroundImage !== "none") throw new Error("Expected solid Mixer text backing layers");
        backgrounds.push(style.backgroundColor);
        if (layer === strip) break;
      }
      for (const color of backgrounds.reverse()) paint(color);
      const background = opaqueRgb();
      context.clearRect(0, 0, 1, 1);
      paint(getComputedStyle(element).color);
      return { foreground: opaqueRgb(), background };
    });
    const ratio = contrastRatio(foreground, background);
    expect.soft(ratio, `${theme} Master LR contrast (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
  }
});

test("Workspace mixer disclosure and guarded F9 preserve focus and compact roll space", async ({ app, mock }) => {
  const snapshot: MixerSnapshot = {
    generation: (await mock.view()).generation, revision: 0, routeInputs: [{ track: 0, from: [] }],
    mixer: {
      mode: "legacyDirect",
      tracks: [{ id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] }],
      sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 1, nextSendId: 1,
    },
    sources: [{ source: { channel: 1 }, name: "Kick", instrument: "sampler" }],
    effects: [],
    unsupported: { mute: "Mute unavailable.", solo: "Solo unavailable.", bypass: "Bypass unavailable.", detector: "Detector unavailable." },
  };
  const toggle = app.getByRole("button", { name: "Mixer", exact: true });
  const mixer = app.getByRole("region", { name: "Mixer", exact: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(mixer).toHaveCount(0);
  expect(await mock.calls("mixer_view")).toHaveLength(0);

  await installMixerFixture(app, snapshot);

  const bpm = app.getByRole("textbox", { name: "BPM" });
  await bpm.focus();
  await app.keyboard.press("F9");
  await expect(bpm).toBeFocused();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  const settings = app.locator("button.chip[aria-haspopup='dialog']");
  await settings.click();
  const dialog = app.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await dialog.focus();
  await app.keyboard.press("F9");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await app.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await toggle.focus();
  await app.keyboard.press("Shift+F9");
  await toggle.dispatchEvent("keydown", { key: "F9", repeat: true, bubbles: true, cancelable: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(await mock.calls("mixer_view")).toHaveLength(0);

  await app.keyboard.press("F7");
  const notes = app.getByRole("group", { name: "Piano roll note grid" });
  await expect(notes).toBeFocused();
  await app.setViewportSize({ width: 900, height: 560 });
  await expect.poll(() => notes.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(112);
  await expect(notes).toBeInViewport();
  await app.keyboard.press("F9");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(mixer).toBeFocused();
  await expect(notes).toHaveCount(0);
  const add = mixer.getByRole("button", { name: "Add track" });
  await expect(add).toBeInViewport({ ratio: 1 });
  await expect(mixer.getByRole("slider", { name: "Master level" })).toBeInViewport({ ratio: 1 });
  await expect(mixer.getByRole("slider", { name: "Master pan" })).toBeInViewport({ ratio: 1 });
  await mixer.getByRole("button", { name: "Add track" }).evaluate((el) => el.closest(".mx-workspace-mixer")!.scrollTo(0, 160));
  await expect(add).toBeInViewport({ ratio: 1 });
  await expect(mixer.getByRole("heading", { name: "Master" })).toBeInViewport({ ratio: 1 });

  await app.keyboard.press("F9");
  await expect(mixer).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(app.getByRole("region", { name: "Playlist", exact: true })).toBeVisible();
  await expect(notes).toHaveCount(0);
  await app.setViewportSize({ width: 1280, height: 800 });

  await toggle.click();
  await expect(mixer).toBeFocused();
  await expect(mixer.getByRole("button", { name: "Add track" })).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toBeFocused();
  await expect(mixer).toHaveCount(0);
  const readsAfterClose = (await mock.calls("mixer_view")).length;
  await app.getByRole("button", { name: "Mute Kick", exact: true }).click();
  await expect.poll(async () => (await mock.view()).dirty).toBe(true);
  expect(await mock.calls("mixer_view")).toHaveLength(readsAfterClose);
});

test("F9 reveals the selected channel's mixer assignment beyond the first page", async ({ app, mock }) => {
  await app.setViewportSize({ width: 900, height: 560 });
  const master = { id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] };
  const tracks = Array.from({ length: 19 }, (_, i) => ({ ...master, id: i + 1, name: `Bus ${i + 1}`, output: 0 }));
  await installMixerFixture(app, {
    generation: (await mock.view()).generation, revision: 1,
    routeInputs: [{ track: 0, from: tracks.map(t => t.id) }, ...tracks.map(t => ({ track: t.id, from: [] }))],
    mixer: { mode: "routed", tracks: [master, ...tracks], sends: [], sidechains: [],
      sources: [{ source: { channel: 1 }, destination: 19 }], nextTrackId: 20, nextInsertId: 1, nextSendId: 1 },
    sources: [{ source: { channel: 1 }, name: "Kick", instrument: "sampler" }], effects: [], unsupported: {},
  });
  const source = app.getByRole("button", { name: /^Kick Kick/ });
  await source.press("F9");
  const mixer = app.getByRole("region", { name: "Mixer", exact: true });
  await expect(mixer.getByRole("heading", { name: "Bus 19" })).toBeVisible();
  await expect(mixer.getByRole("slider", { name: "Bus 19 level" })).toBeInViewport({ ratio: 1 });
  await app.keyboard.press("F9");
  await expect(source).toBeFocused();
});

test("mixer draws changed stereo peaks and expires them without idle frames", async ({ app, mock }) => {
  const generation = (await mock.view()).generation;
  const master = { id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] };
  await installMixerFixture(app, {
    generation, revision: 1, routeInputs: [{ track: 0, from: [7] }, { track: 7, from: [] }],
    mixer: {
      mode: "routed", tracks: [master, { ...master, id: 7, name: "Drum bus", output: 0 }],
      sends: [], sidechains: [], sources: [], nextTrackId: 8, nextInsertId: 1, nextSendId: 1,
    },
    sources: [], effects: [],
    unsupported: { mute: "Mute unavailable.", solo: "Solo unavailable.", bypass: "Bypass unavailable.", detector: "Detector unavailable." },
  }, 7);

  const toggle = app.getByRole("button", { name: "Mixer", exact: true });
  expect(await mock.calls("mixer_meter")).toHaveLength(0);
  await toggle.click();
  const mixer = app.getByRole("region", { name: "Mixer", exact: true });
  const strip = mixer.getByRole("region", { name: "Drum bus", exact: true });
  const bars = strip.getByRole("img", { name: "Drum bus meter" }).locator(".mx-meter-bar");
  const clear = strip.getByRole("button", { name: "Clear Drum bus clip" });
  const sample = async (label: string, polling = true) => {
    const result = await app.evaluate(() => window.mixerMeterProbe.sample());
    console.log(`Mixer ${label}: ${JSON.stringify(result)}`);
    expect(result.attributed).toBeGreaterThan(0);
    expect(result.frames).toBeGreaterThan(5);
    if (polling) expect(result.polls).toBeGreaterThan(5);
    else expect(result.polls).toBe(0);
    expect.soft(result.draws, label).toBe(0);
  };
  await expect(bars.first()).toHaveAttribute("style", /scaleY\(0\)/);
  await sample("silent");

  await app.evaluate(() => { window.mixerMeterProbe.peaks = [1.25, 0.25]; });
  await expect(clear).toBeEnabled();
  await expect(bars.first()).toHaveAttribute("style", /scaleY\(1\)/);
  await expect(bars.first()).toHaveClass(/\bclip\b/);
  const right = 1 + 20 * Math.log10(0.25) / 60;
  await expect.poll(() => bars.last().evaluate(el => Number((el as HTMLElement).style.transform.slice(7, -1))))
    .toBeCloseTo(right, 4);
  await sample("steady nonzero");
  await app.evaluate(() => { window.mixerMeterProbe.peaks = [1.5, 0.25]; });
  await sample("above cap");
  await app.evaluate(() => { window.mixerMeterProbe.peaks = null; });
  await expect(bars.first()).toHaveAttribute("style", /scaleY\(0\)/);
  await expect(bars.last()).toHaveAttribute("style", /scaleY\(0\)/);
  await expect(bars.first()).not.toHaveClass(/\bclip\b/);
  await expect(clear).toBeEnabled();
  await sample("null captures");
  await clear.click();
  await app.evaluate(() => { window.mixerMeterProbe.peaks = [1.25, 0.25]; });
  const observed = (await mock.calls("mixer_meter")).length;
  await expect.poll(async () => (await mock.calls("mixer_meter")).length).toBeGreaterThan(observed);
  await expect(strip.getByRole("button", { name: "Drum bus has not clipped" })).toBeDisabled();

  await toggle.click();
  await expect(mixer).toHaveCount(0);
  await expect.poll(async () => (await mock.calls("mixer_meter")).at(-1)?.args)
    .toEqual({ generation, revision: 1, tracks: [] });
  const requests = await mock.calls("mixer_meter");
  expect(requests.slice(0, -1).every(({ args }) => args.generation === generation && args.revision === 1
    && Array.isArray(args.tracks) && args.tracks.length === 1 && args.tracks[0] === 7)).toBe(true);
  await sample("closed", false);

  // The standalone still source has a ready value and emits no timed observations.
  await app.goto("/mixer-fixture.html?tracks=35&still=1");
  const farStrip = app.getByRole("region", { name: "Track 35", exact: true });
  await expect(farStrip).toHaveCount(0);
  await app.locator(".mx-scroll").evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await expect(farStrip.getByRole("img", { name: "Track 35 meter" }).locator(".mx-meter-bar").first())
    .toHaveAttribute("style", /scaleY\(0\.\d*[1-9]/);
});
