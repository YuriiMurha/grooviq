import type { Locator, Page } from "@playwright/test";
import type { MixerSnapshot } from "../src/api/mixer";
import { expect, project, soundsFor, test } from "./fixture";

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

async function checkDockBounds(playlist: Locator, maxSelectionOverflow = 0) {
  await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ })).toBeVisible();
  const geometry = await playlist.evaluate((dock) => {
    const dockBox = dock.getBoundingClientRect();
    const bottomOverflow = (box: DOMRect) => Math.max(0, box.bottom - dockBox.bottom);
    const selection = [...dock.querySelectorAll(".playlist-selection > *")]
      .map((control) => control.getBoundingClientRect())
      .filter((box) => box.height > 0);
    const status = dock.querySelector(".playlist-status")?.getBoundingClientRect();
    const cancel = dock.querySelector(".playlist-status > button")?.getBoundingClientRect();
    return {
      dock: dockBox.height,
      lane: dock.querySelector("canvas")?.getBoundingClientRect().height,
      status: status?.height,
      selectionOverflow: Math.max(0, ...selection.map(bottomOverflow)),
      cancel: cancel && { width: cancel.width, height: cancel.height, overflow: bottomOverflow(cancel) },
    };
  });
  expect(geometry.selectionOverflow, "selection controls past the dock edge").toBeLessThanOrEqual(maxSelectionOverflow);
  return geometry;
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

      const height = (await playlist.boundingBox())?.height ?? 0;
      if (viewport.width === 900) expect(height).toBeCloseTo(208.4, 0);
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

      if (viewport.width === 900) {
        const audio = "/qa/audio/Break.wav";
        const box = await canvas.boundingBox();
        if (!box) throw new Error("Playlist canvas unavailable for the generated audio drop");
        const cancel = status.getByRole("button", { name: "Cancel audio import" });
        await mock.holdAudioRead(audio);
        try {
          await mock.dropAudio(audio, { x: box.x + 60, y: box.y + 32 });
          await expect(status.getByRole("status")).toHaveText("Importing audio…");
          await expect(cancel).toBeEnabled();
          await expect(canvas).toBeDisabled();
          await expectFit(statusLabels.or(cancel), ".playlist-status");
          measurements["import status"] = await textSamples(statusLabels.or(cancel));
          expect(measurements["import status"]).toHaveLength(4);
          expect((await playlist.boundingBox())?.height).toBe(height);
          expect((await canvas.boundingBox())?.height).toBeGreaterThanOrEqual(64);
          // At 900×560 the 10px baseline put the lowest selection control 22.61px
          // below the dock during import. Preserve the 28px Cancel target and guard
          // against worsening that existing overlap.
          bounds.importing = await checkDockBounds(playlist, 22.61);
          expect(bounds.importing.cancel).toMatchObject({ height: 28, overflow: 0 });
          await expect(cancel).toBeInViewport({ ratio: 1 });
          await playlist.screenshot({ path: info.outputPath("playlist-import.png") });
          await cancel.click();
          await expect(cancel).toBeDisabled();
          await expect.poll(async () => (await mock.calls("audio_cancel_ticket")).length).toBe(1);
        } finally {
          await mock.releaseAudioRead(audio);
        }
        await expect(status.getByRole("status")).toHaveText("Audio import cancelled");
        await expect(cancel).toHaveCount(0);
        await expect(canvas).toBeEnabled();
        await expectFit(statusLabels, ".playlist-status");
        measurements["cancelled status"] = await textSamples(statusLabels);
        expect(measurements["cancelled status"]).toHaveLength(3);
        bounds.cancelled = await checkDockBounds(playlist);
      }
      expect(await mock.calls("transport_play")).toHaveLength(0);

      await info.attach("playlist-text", { body: JSON.stringify({ bounds, measurements }), contentType: "application/json" });
      for (const [name, samples] of Object.entries(measurements)) {
        expect.soft(samples.filter(({ size }) => size < 11), `${name} below 11 CSS px`).toEqual([]);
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
