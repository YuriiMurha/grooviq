import type { Locator } from "@playwright/test";
import { expect, generatedWav, project, soundsFor, test } from "./fixture";
import { choosePickerOption, pickerButton } from "./listPickerHelpers";

const scene = project(["Kick"], {}, { nextId: 10,
  arrangement: {
    tracks: [{ id: 2, name: "Beat lane", color: 1, mute: false }],
    clips: [
      { id: 3, track: 2, name: "Beat", startTick: 0, muted: false, content: {
        type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 3840 } },
      { id: 4, track: 2, name: "Break", startTick: 3840, muted: false, content: {
        type: "audio", asset: 5, sourceStart: 0, sourceEnd: 8000, gain: 1, fadeIn: 0, fadeOut: 0, reverse: false } },
      { id: 6, track: 2, name: "Sweep", startTick: 7680, muted: false, content: {
        type: "automation", target: { type: "channelPan", channel: 1 }, priority: 7, offsetTick: 0,
        lengthTicks: 3840, points: [{ tick: 0, value: 0, mode: "linear" }] } },
    ],
    audioAssets: [{ id: 5, sourceRate: 8000, sourceFrames: 8000, sample: { path: "break.wav", file: "samples/break.wav" },
      originalTempo: null, originalKey: null }],
    loopRegion: null,
  },
  arrangementMedia: { 5: generatedWav({ rate: 8000, samples: Array<number>(8000).fill(0) }) },
});
test.use({ seed: { project: scene, files: soundsFor(["Kick"]), audioLog: [] } });

async function reachable(control: Locator) {
  await control.focus();
  await expect(control).toBeFocused();
  await expect.poll(() => control.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return element.contains(hit);
  })).toBe(true);
}

for (const [width, height, mixer] of [[640, 400, false], [640, 400, true], [900, 560, true]] as const) {
  test(`Playlist selections stay reachable above the ${mixer ? "mixer" : "rack"} at ${width}×${height}`, async ({ app }) => {
    await app.setViewportSize({ width, height });
    await expect(app.getByRole("complementary", { name: "Patterns" })).toHaveAttribute("aria-busy", "false");
    if (mixer) {
      // The shared fixture leaves Mixer reads to each spec.
      await app.evaluate(() => {
        const shell = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, ...args: unknown[]) => Promise<unknown> } }).__TAURI_INTERNALS__;
        const invoke = shell.invoke.bind(shell);
        shell.invoke = async (cmd, ...args) => {
          if (cmd === "mixer_meter") return null;
          if (cmd !== "mixer_view") return invoke(cmd, ...args);
          return { generation: 0, revision: 0, routeInputs: [{ track: 0, from: [] }],
            mixer: { mode: "legacyDirect", tracks: [{ id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0,
              mute: false, solo: false, inserts: [] }], sends: [], sidechains: [], sources: [],
              nextTrackId: 1, nextInsertId: 1, nextSendId: 1 },
            sources: [{ source: { channel: 1 }, name: "Kick", instrument: "sampler" }], effects: [],
            unsupported: { mute: "Unavailable", solo: "Unavailable", bypass: "Unavailable", detector: "Unavailable" } };
        };
      });
      await app.keyboard.press("F9");
      await expect(app.getByRole("region", { name: "Mixer", exact: true })).toBeVisible();
    }
    await app.keyboard.press("F5");
    const playlist = app.getByRole("region", { name: "Playlist", exact: true });
    const rack = app.getByRole("region", { name: "Channel rack", exact: true });
    const canvas = playlist.getByRole("application", { name: "Playlist clips" });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await app.evaluate(async () => { await document.fonts.ready; });
    for (const [name, tick] of [["Beat", 0], ["Break", 3840], ["Sweep", 7680]] as const) {
      const selection = pickerButton(app, "Selected playlist clip");
      await reachable(selection);
      await choosePickerOption(app, "Selected playlist clip", `${name} · Track 1 · ${tick} ticks`);
      await expect(selection).toHaveAccessibleName(new RegExp(name));
      const status = playlist.getByRole("status");
      await status.scrollIntoViewIfNeeded();
      await expect(status).toBeInViewport({ ratio: 0.99 });
      await reachable(playlist.getByRole("button", { name: "Delete selected clip", exact: true }));
      if (name === "Break") await reachable(playlist.getByRole("button", { name: "Reverse" }));
      if (name === "Sweep") await reachable(playlist.getByRole("textbox", { name: "Overlap priority" }));
      await expect(rack).toBeInViewport();
      await expect.poll(async () => {
        const [panel, below] = await Promise.all([playlist.boundingBox(), rack.boundingBox()]);
        return panel && below && below.height > 0 && panel.y + panel.height <= below.y;
      }).toBe(true);
      await expect.poll(() => playlist.evaluate(panel => panel.scrollWidth - panel.clientWidth)).toBeLessThanOrEqual(1);
      await reachable(canvas);
    }
  });
}

test("a held press below an inspected clip stays on its track when the Playlist is scrolled", async ({ app, mock }) => {
  await app.setViewportSize({ width: 640, height: 400 });
  await expect(app.getByRole("complementary", { name: "Patterns" })).toHaveAttribute("aria-busy", "false");
  await app.keyboard.press("F5");
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  const canvas = playlist.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  const pressBelowBreak = async (x: number) => {
    await choosePickerOption(app, "Selected playlist clip", "Break · Track 1 · 3840 ticks");
    await expect(playlist.getByRole("group", { name: "Audio clip inspector" })).toBeVisible();
    await app.evaluate(async () => { await document.fonts.ready; });
    await playlist.evaluate(panel => { panel.scrollTop = panel.scrollHeight; });
    expect(await playlist.evaluate(panel => panel.scrollTop)).toBeGreaterThan(0);
    // Expose the first empty lane below Break at the same time as the inspector.
    const tracks = playlist.locator(".playlist-scroll");
    await tracks.evaluate(el => { el.scrollTop = 45; });
    await expect.poll(async () => {
      const [viewport, grid] = await Promise.all([tracks.boundingBox(), canvas.boundingBox()]);
      return viewport && grid && Math.abs(grid.y - viewport.y);
    }).toBeLessThan(1);
    // The wrapped toolbar can hide the top of the canvas when the inspector is open.
    const [start, viewport, panel, scrollTop] = await Promise.all([
      canvas.boundingBox(), tracks.boundingBox(), playlist.boundingBox(), tracks.evaluate(el => el.scrollTop),
    ]);
    if (!start || !viewport || !panel) throw new Error("Missing Playlist geometry");
    const rowHeight = 64;
    const laneTop = viewport.y + rowHeight - scrollTop;
    const top = Math.max(laneTop, start.y, viewport.y, panel.y);
    const bottom = Math.min(laneTop + rowHeight, start.y + start.height, viewport.y + viewport.height, panel.y + panel.height);
    expect(bottom, "Track 2 must have a visible press target").toBeGreaterThan(top);
    const point = { x: start.x + x, y: (top + bottom) / 2 };
    await app.mouse.move(point.x, point.y);
    expect(await canvas.evaluate((el, p) => document.elementFromPoint(p.x, p.y) === el, point)).toBe(true);
    await app.mouse.down();
    await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const held = await canvas.boundingBox();
    await app.mouse.up();
    expect(held?.y).toBe(start.y);
  };
  await pressBelowBreak(240);
  await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(1);
  await expect.poll(() => mock.eval(`m => {
    const { tracks, clips } = m.state.project.arrangement;
    return tracks.length === 2 && clips.length === 4 && clips[3].track === tracks[1].id;
  }`)).toBe(true);

  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await playlist.getByRole("button", { name: "Select", exact: true }).click();
  // To the left of the new clip, the Select tool starts a marquee.
  await pressBelowBreak(96);
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
});
