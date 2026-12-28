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

for (const [width, height] of [[640, 400], [900, 560], [1280, 800]]) for (const mixer of [false, true]) {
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
    const canvas = playlist.getByRole("application", { name: "Playlist clips" });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await app.evaluate(async () => { await document.fonts.ready; });
    for (const [name, tick] of [["Beat", 0], ["Break", 3840], ["Sweep", 7680]] as const) {
      const selection = pickerButton(app, "Selected playlist clip");
      await reachable(selection);
      await choosePickerOption(app, "Selected playlist clip", `${name} · Track 1 · ${tick} ticks`);
      await expect(selection).toHaveAccessibleName(new RegExp(name));
      const status = playlist.getByRole("status").filter({ hasText: "3 clips" });
      await status.scrollIntoViewIfNeeded();
      await expect(status).toBeInViewport({ ratio: 0.99 });
      await reachable(playlist.getByRole("button", { name: "Delete selected clip", exact: true }));
      if (name === "Break") await reachable(playlist.getByRole("button", { name: "Reverse" }));
      if (name === "Sweep") await reachable(playlist.getByRole("textbox", { name: "Overlap priority" }));
      await expect.poll(() => playlist.evaluate(panel => {
        const below = panel.nextElementSibling!.getBoundingClientRect();
        const rect = panel.getBoundingClientRect();
        return rect.bottom <= below.top + 1 && below.height >= 63 && panel.scrollWidth <= panel.clientWidth + 1;
      })).toBe(true);
      await app.screenshot({path: `evidence/${width}-${mixer ? "mixer" : "rack"}-${name}.png`,scale:"css"});
      await reachable(canvas);
    }
  });
}
