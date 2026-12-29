import type { Locator, Page } from "@playwright/test";
import type { MixerSnapshot } from "../src/api/mixer";
import { expect, generatedWav, project, soundsFor, test } from "./fixture";

test.use({ seed: { project: project(["Kick"], { 1: [0, 4, 8, 12] }), files: soundsFor(["Kick"]) } });

async function textSamples(labels: Locator) {
  return labels.evaluateAll((elements) => elements.flatMap((element) => {
    const text = element.textContent?.trim();
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    if (!text || style.visibility !== "visible" || !box.width || !box.height) return [];
    return [{ text, size: Number.parseFloat(style.fontSize) }];
  }));
}

async function expectFit(labels: Locator, containerSelector: string) {
  for (const label of await labels.all()) {
    await expect(label).toBeInViewport({ ratio: 0.99 });
    const spills = await label.evaluate((element, selector) => {
      const container = element.closest(selector);
      if (!container) throw new Error(`Missing text container: ${selector}`);
      const box = element.getBoundingClientRect();
      const boundary = container.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      // The seeded names are short. Check their full text without imposing the same
      // constraint on arbitrary names, which the Playlist deliberately ellipsizes.
      const tolerance = 1;
      return text.width <= 0 || text.height <= 0 ||
        text.left < Math.max(box.left, boundary.left) - tolerance ||
        text.right > Math.min(box.right, boundary.right) + tolerance ||
        text.top < boundary.top - tolerance || text.bottom > boundary.bottom + tolerance;
    }, containerSelector);
    expect(spills, `"${await label.textContent()}" fits within ${containerSelector}`).toBe(false);
  }
}

async function checkDockBounds(playlist: Locator) {
  await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ })).toBeVisible();
  const geometry = await playlist.evaluate((dock) => {
    const dockBox = dock.getBoundingClientRect();
    const bottomOverflow = (box: DOMRect) => Math.max(0, box.bottom - dockBox.bottom);
    const selection = [...dock.querySelectorAll(".playlist-selection > :not([hidden])")]
      .map((control) => control.getBoundingClientRect())
      .filter((box) => box.height > 0);
    const status = dock.querySelector(".playlist-status")?.getBoundingClientRect();
    return {
      dock: dockBox.height,
      lane: dock.querySelector("canvas")?.getBoundingClientRect().height,
      status: status?.height,
      selectionOverflow: Math.max(0, ...selection.map(bottomOverflow)),
    };
  });
  expect(geometry.selectionOverflow, "selection controls past the dock edge").toBe(0);
  return geometry;
}

/** With just one channel, the Playlist gets every pixel below the rack. */
async function playlistHeight(app: Page, playlist: Locator) {
  const rack = await app.getByRole("region", { name: "Channel rack" }).boundingBox();
  const lower = await playlist.boundingBox();
  const bottom = await app.locator(".hintbar").boundingBox();
  if (!rack || !lower || !bottom) throw new Error("Missing workspace bounds");
  expect(Math.abs(lower.y - (rack.y + rack.height))).toBeLessThanOrEqual(1);
  expect(lower.y + lower.height).toBeCloseTo(bottom.y, 0);
  expect(lower.height).toBeGreaterThanOrEqual(208);
  return lower.height;
}

async function mountMixer(app: Page, generation: number) {
  const master = { id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] };
  const snapshot: MixerSnapshot = {
    generation, revision: 1, routeInputs: [{ track: 0, from: [7] }, { track: 7, from: [] }],
    mixer: {
      mode: "routed", tracks: [master, { ...master, id: 7, name: "Drums", output: 0 }],
      sends: [], sidechains: [], sources: [], nextTrackId: 8, nextInsertId: 1, nextSendId: 1,
    },
    sources: [], effects: [],
    unsupported: { mute: "Mute unavailable.", solo: "Solo unavailable.", bypass: "Bypass unavailable.", detector: "Detector unavailable." },
  };
  // Same native-boundary stand-in as m4-mixer-mount. The app still makes the
  // actual panel, strip and control DOM through the production Mixer host.
  await app.evaluate((state) => {
    const shell = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    shell.invoke = (command, args, options) => {
      if (command === "mixer_view") return Promise.resolve(structuredClone(state));
      if (command === "mixer_meter") return Promise.resolve(null);
      return invoke(command, args, options);
    };
  }, snapshot);
  await app.getByRole("button", { name: "Mixer", exact: true }).click();
  return app.getByRole("region", { name: "Mixer", exact: true });
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 900, height: 560 }]) {
  test.describe(`${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    test("Playlist functional text clears the 11 px floor and fits", async ({ app, mock }, info) => {
      await expect(app.getByRole("complementary", { name: "Patterns" })).toHaveAttribute("aria-busy", "false");
      await app.keyboard.press("F5");
      const playlist = app.getByRole("region", { name: "Playlist", exact: true });
      const canvas = playlist.getByRole("application", { name: "Playlist clips" });
      const loop = playlist.getByRole("group", { name: "Playlist loop ruler" });
      const seek = playlist.getByRole("group", { name: "Playlist seek ruler" });
      const lane = playlist.locator(".playlist-labels");
      const status = playlist.locator(".playlist-status");
      await expect(playlist).toHaveAttribute("aria-busy", "false");
      await expect(canvas).toHaveAttribute("data-renderer", /webgl2|canvas2d/);
      for (const surface of [loop, seek, canvas]) await expect(surface).toBeEnabled();

      await canvas.click({ position: { x: 48, y: 32 } });
      await expect(status.getByRole("status")).toHaveText("1 clips");
      await app.evaluate(() => document.fonts.ready.then(() => true));

      // The ruler renders extra ticks past its clipped edge. Sample the first
      // three on-screen markings and the separate seek caption.
      const markings = loop.locator("span").filter({ hasText: /^[1-3]$/ });
      const seekLabel = seek.locator("span");
      const trackLabel = lane.locator(".playlist-track-name");
      const clipLabel = lane.getByText("Pattern 1", { exact: true });
      const statusLabels = status.locator("span");
      const readyGroups = [
        { name: "bar markings", labels: markings, count: 3, container: ".playlist-ruler" },
        { name: "seek caption", labels: seekLabel, count: 1, container: ".playlist-ruler" },
        { name: "track name", labels: trackLabel, count: 1, container: ".playlist-labels" },
        { name: "clip name", labels: clipLabel, count: 1, container: ".playlist-labels" },
        { name: "ready status", labels: statusLabels, count: 3, container: ".playlist-status" },
      ];
      const measurements: Record<string, Awaited<ReturnType<typeof textSamples>>> = {};
      const bounds: Record<string, Awaited<ReturnType<typeof checkDockBounds>>> = {};
      for (const { name, labels, count, container } of readyGroups) {
        await expect(labels).toHaveCount(count);
        measurements[name] = await textSamples(labels);
        expect(measurements[name], name).toHaveLength(count);
        await expectFit(labels, container);
      }

      const height = await playlistHeight(app, playlist);
      expect((await loop.boundingBox())?.height).toBe(20);
      expect((await seek.boundingBox())?.height).toBe(18);
      expect((await canvas.boundingBox())?.height).toBeGreaterThanOrEqual(64);
      bounds.ready = await checkDockBounds(playlist);
      await playlist.screenshot({ path: info.outputPath("playlist-ready.png") });

      await mock.eval("(m) => m.holdCommand('arrangement_edit')");
      try {
        await canvas.click({ position: { x: 288, y: 32 } });
        await expect(playlist).toHaveAttribute("aria-busy", "true");
        for (const surface of [loop, seek, canvas]) await expect(surface).toBeDisabled();
        await expect(status.getByRole("status")).toHaveText("Updating playlist…");
        await expectFit(statusLabels, ".playlist-status");
        measurements["busy status"] = await textSamples(statusLabels);
        expect(measurements["busy status"]).toHaveLength(3);
        expect((await playlist.boundingBox())?.height).toBe(height);
        bounds.updating = await checkDockBounds(playlist);
        await playlist.screenshot({ path: info.outputPath("playlist-busy.png") });
      } finally {
        await mock.eval("(m) => m.releaseCommand('arrangement_edit')");
      }
      await expect(status.getByRole("status")).toHaveText("2 clips");
      await expect(playlist).toHaveAttribute("aria-busy", "false");
      for (const surface of [loop, seek, canvas]) await expect(surface).toBeEnabled();

      expect(await mock.calls("transport_play")).toHaveLength(0);

      await info.attach("playlist-text", { body: JSON.stringify({ bounds, measurements }), contentType: "application/json" });
      for (const [name, samples] of Object.entries(measurements)) {
        expect.soft(samples.filter(({ size }) => size < 11), `${name} below 11 CSS px`).toEqual([]);
      }
    });

    test.describe("held audio import", () => {
      const clips = Array.from({ length: 12 }, (_, index) => ({
        id: index + 3, track: 2, name: "Pattern 1", startTick: index * 960, muted: false,
        content: { type: "pattern" as const, pattern: 0, offsetTick: 0, lengthTicks: 960 },
      }));
      test.use({ seed: { project: project(["Kick"], { 1: [0, 4, 8, 12] }, {
        nextId: 3 + clips.length,
        arrangement: { tracks: [{ id: 2, name: "Track 1", color: 0, mute: false }], clips, audioAssets: [], loopRegion: null },
      }), files: soundsFor(["Kick"]) } });

      for (const count of [1, clips.length]) {
        test(`contains the status and controls with ${count} selected`, async ({ app, mock }, info) => {
          await expect(app.getByRole("complementary", { name: "Patterns" })).toHaveAttribute("aria-busy", "false");
          await app.keyboard.press("F5");
          const playlist = app.getByRole("region", { name: "Playlist", exact: true });
          const canvas = playlist.getByRole("application", { name: "Playlist clips" });
          const loop = playlist.getByRole("group", { name: "Playlist loop ruler" });
          const seek = playlist.getByRole("group", { name: "Playlist seek ruler" });
          const status = playlist.getByRole("status");
          const selected = playlist.locator(".playlist-status [aria-live]");
          const cancel = playlist.getByRole("button", { name: "Cancel audio import", exact: true });
          const picker = playlist.getByRole("button", { name: /^Selected playlist clip:/ });
          const help = playlist.locator("#playlist-help");
          const statusLabels = playlist.locator(".playlist-status > span");
          await expect(playlist).toHaveAttribute("aria-busy", "false");
          await expect(status).toHaveText("12 clips");
          await expect(canvas).toBeEnabled();
          await playlist.getByRole("button", { name: "Select", exact: true }).click();
          // At the default 192 px per bar, 960 ticks places each clip 48 px apart.
          await canvas.click({ position: { x: 24, y: 32 } });
          for (let index = 1; index < count; index++) {
            await canvas.click({ position: { x: 24 + index * 48, y: 32 }, modifiers: ["Shift"] });
          }
          await expect(selected).toHaveText(`${count} selected`);
          await app.evaluate(() => document.fonts.ready.then(() => true));
          const height = await playlistHeight(app, playlist);
          const box = await canvas.boundingBox();
          if (!box) throw new Error("Playlist canvas unavailable for the generated audio drop");

          const audio = "/qa/audio/Break.wav";
          await mock.holdAudioRead(audio);
          try {
            await mock.dropAudio(audio, { x: box.x + 60, y: box.y + 32 }, generatedWav({ samples: [0, 0, 0, 0] }));
            await expect(playlist).toHaveAttribute("aria-busy", "true");
            await expect(status).toHaveText("Importing audio…");
            await expect(selected).toHaveText(`${count} selected`);
            for (const surface of [loop, seek, canvas, picker]) await expect(surface).toBeDisabled();
            await expect(cancel).toBeEnabled();
            await expect(canvas).toHaveAccessibleDescription((await help.textContent())?.trim() ?? "");
            await expectFit(statusLabels.or(cancel), ".playlist-status");
            const samples = await textSamples(statusLabels.or(cancel));
            expect(samples).toHaveLength(4);
            for (const { text, size } of samples) expect(size, text).toBeGreaterThanOrEqual(11);
            expect((await cancel.boundingBox())?.height).toBeGreaterThanOrEqual(28);
            expect((await playlist.boundingBox())?.height).toBe(height);
            expect((await canvas.boundingBox())?.height).toBeGreaterThanOrEqual(64);
            expect((await loop.boundingBox())?.height).toBe(20);
            expect((await seek.boundingBox())?.height).toBe(18);

            const footer = await playlist.evaluate(dock => {
              const boundary = dock.getBoundingClientRect();
              const status = dock.querySelector(".playlist-status");
              const selection = dock.querySelector(".playlist-selection");
              if (!selection) throw new Error("Missing Playlist selection row");
              const controls = [...dock.querySelectorAll(".playlist-status > *, .playlist-selection > :not([hidden])")];
              return {
                theme: document.documentElement.dataset.theme,
                dock: boundary.toJSON(),
                lane: dock.querySelector("canvas")?.getBoundingClientRect().toJSON(),
                status: status?.getBoundingClientRect().toJSON(),
                selection: selection.getBoundingClientRect().toJSON(),
                controls: controls.map(element => {
                  const box = element.getBoundingClientRect();
                  return {
                    text: element.textContent?.trim(),
                    box: box.toJSON(),
                    overflow: Math.max(0, boundary.left - box.left, box.right - boundary.right,
                      boundary.top - box.top, box.bottom - boundary.bottom),
                  };
                }),
              };
            });
            await app.screenshot({ path: info.outputPath("playlist-import.png") });
            await info.attach("playlist-import-geometry", { body: JSON.stringify(footer), contentType: "application/json" });
            expect.soft(footer.selection.bottom, "selection row extends past the Playlist dock").toBeLessThanOrEqual(footer.dock.bottom);
            expect(footer.controls).toHaveLength(9);
            for (const { text, box, overflow } of footer.controls) {
              expect(box.width, text).toBeGreaterThan(0);
              expect(box.height, text).toBeGreaterThan(0);
              expect.soft(overflow, `"${text}" extends past the Playlist dock`).toBe(0);
            }
            const imports = await mock.calls("audio_import");
            expect(imports).toHaveLength(1);
            const { ticket } = imports[0].args;
            expect(typeof ticket === "number" && Number.isSafeInteger(ticket) && ticket > 0).toBe(true);
            if (count === 1) {
              // WebKit can leave the previous control focused after a button click.
              await playlist.getByRole("button", { name: "Select", exact: true }).focus();
              await cancel.click();
            } else {
              await cancel.press("Enter");
            }
            await expect(cancel).toBeDisabled();
            await expect.poll(async () => (await mock.calls("audio_cancel_ticket")).map(({ cmd, args }) => ({ cmd, args })))
              .toEqual([{ cmd: "audio_cancel_ticket", args: { ticket } }]);
          } finally {
            await mock.releaseAudioRead(audio);
          }
          await expect(status).toHaveText("Audio import cancelled");
          await expect(cancel).toHaveCount(0);
          await expect(playlist).toHaveAttribute("aria-busy", "false");
          await expect(selected).toHaveText(`${count} selected`);
          await expect(canvas).toBeEnabled();
          if (count === 1) await expect(canvas).not.toBeFocused();
          else await expect(canvas).toBeFocused();
          await expect(picker).toBeEnabled();
          await expectFit(statusLabels, ".playlist-status");
          await checkDockBounds(playlist);
          expect(await mock.calls("arrangement_edit")).toHaveLength(0);
          expect(await mock.calls("transport_play")).toHaveLength(0);
        });
      }
    });

    test("mounted Mixer strip labels and readouts clear the 11 px floor", async ({ app, mock }, info) => {
      const mixer = await mountMixer(app, (await mock.view()).generation);
      const strip = mixer.getByRole("region", { name: "Drums", exact: true });
      await expect(strip.getByRole("button", { name: "Drums", exact: true })).toBeVisible();
      const samples = [];
      for (const selector of [".mx-kind", ".mx-index", ".mx-name", ".mx-tools .mx-tool", ".mx-scale span", ".mx-db", ".mx-out button"]) {
        const labels = strip.locator(selector);
        await expect(labels.first()).toBeVisible();
        await labels.first().scrollIntoViewIfNeeded();
        await expect(labels.first()).toBeInViewport();
        const measurements = await textSamples(labels);
        expect(measurements.length, selector).toBeGreaterThan(0);
        samples.push(...measurements);
      }
      await app.screenshot({ path: info.outputPath("mixer-strip.png") });
      await info.attach("mixer-text", { body: JSON.stringify(samples), contentType: "application/json" });
      expect(samples.filter(({ size }) => size < 11), "Mixer strip text below 11 CSS px").toEqual([]);
    });
  });
}
