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

test.describe("Playlist state through workspace changes", () => {
  const song = structuredClone(scene);
  for (let i = 0; i < 8; i++) {
    song.arrangement!.tracks.push({ id: song.nextId++, name: `Lane ${i + 2}`, color: 2, mute: false });
  }
  test.use({ seed: { project: song, files: soundsFor(["Kick"]), audioLog: [] } });

  test("a tall compact window keeps one full lane and Escape leaves an idle Playlist for the rack", async ({ app }) => {
    await app.setViewportSize({ width: 960, height: 1050 });
    const playlist = app.getByRole("region", { name: "Playlist", exact: true });
    const notes = app.getByRole("group", { name: "Piano roll note grid" });
    const canvas = playlist.getByRole("application", { name: "Playlist clips" });
    const track = playlist.locator(".playlist-scroll");
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    for (const target of [playlist.getByRole("group", { name: "Playlist seek ruler" }),
      playlist.getByRole("group", { name: "Playlist loop ruler" }), canvas]) {
      await app.keyboard.press("F7");
      await expect(notes).toBeFocused();
      await expect.poll(() => track.evaluate((el) => {
        const bottom = el.closest(".playlist")!.getBoundingClientRect().bottom;
        return Math.min(el.clientHeight, bottom - el.getBoundingClientRect().top);
      })).toBeGreaterThanOrEqual(64);
      await target.focus();
      if (target === canvas) {
        await app.keyboard.press("ArrowRight");
        await app.keyboard.press("Escape");
        await expect(notes).toBeVisible();
      }
      await app.keyboard.press("Escape");
      await expect(notes).toHaveCount(0);
      await expect(app.getByRole("button", { name: /^Kick Kick/ })).toBeFocused();
    }
  });

  test("folding for notes and switching to the mixer retain the Playlist camera and selection", async ({ app }) => {
    await app.setViewportSize({ width: 900, height: 560 });
    const playlist = app.getByRole("region", { name: "Playlist", exact: true });
    await expect(playlist.getByRole("application", { name: "Playlist clips" })).toHaveAttribute("aria-disabled", "false");
    await choosePickerOption(app, "Selected playlist clip", "Beat · Track 1 · 0 ticks");
    const selection = pickerButton(app, "Selected playlist clip");
    await expect(selection).toHaveAccessibleName(/Beat/);
    const tool = playlist.getByRole("button", { name: "Select", exact: true });
    await tool.click();
    const canvas = playlist.getByRole("application", { name: "Playlist clips" });
    const probe = await canvas.evaluateHandle((element: HTMLCanvasElement) => {
      let draws = 0;
      const gl = element.getContext("webgl2");
      if (gl) {
        const clear = gl.clear.bind(gl);
        gl.clear = (mask) => { draws++; clear(mask); };
      } else {
        const ctx = element.getContext("2d")!;
        const fill = ctx.fillRect.bind(ctx);
        ctx.fillRect = (...args) => { draws++; fill(...args); };
      }
      return { element, draws: () => draws };
    });
    const zoom = playlist.getByRole("slider", { name: "Playlist zoom" });
    await zoom.press("End");
    const scale = await zoom.inputValue();
    expect(Number(scale)).toBeGreaterThan(192);
    const camera = playlist.locator(".playlist-scroll");
    await camera.evaluate(el => el.scrollTo(240, 32));
    const position = () => camera.evaluate(el => [el.scrollLeft, el.scrollTop]);
    await expect.poll(position).toEqual([240, 32]);
    const draws = () => probe.evaluate(p => p.draws());
    await expect.poll(draws).toBeGreaterThan(0);
    for (const key of ["F7", "F9", "F7"]) {
      await app.keyboard.press(key);
      if (key === "F7") await app.getByRole("button", { name: "Maximize notes" }).click();
      await expect(playlist).toBeHidden();
      const hidden = await draws();
      await app.evaluate(async () => {
        window.dispatchEvent(new Event("resize"));
        for (let frame = 0; frame < 4; frame++) await new Promise(resolve => requestAnimationFrame(resolve));
      });
      expect(await draws()).toBe(hidden);
      if (key === "F7") await app.locator(".playlist-restore").click();
      else await app.keyboard.press("F5");
      await expect(playlist).toBeVisible();
      expect(await canvas.evaluate((el, p) => el === p.element, probe)).toBe(true);
      await expect.poll(draws).toBeGreaterThan(hidden);
      await expect(tool).toHaveAttribute("aria-pressed", "true");
      await expect(zoom).toHaveValue(scale);
      await expect(selection).toHaveAccessibleName(/Beat/);
      await expect.poll(position).toEqual([240, 32]);
    }
    await probe.dispose();
  });
});

test("retry restores the Playlist display on a fresh canvas and keeps the selected clip", async ({ app, mock }) => {
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  const grid = playlist.getByRole("application", { name: "Playlist clips" });
  await expect(grid).toHaveAttribute("aria-disabled", "false");
  await choosePickerOption(app, "Selected playlist clip", "Beat · Track 1 · 0 ticks");
  const old = await grid.elementHandle();
  await grid.dispatchEvent("webglcontextlost", { cancelable: true });
  await expect(grid).toHaveAttribute("aria-disabled", "true");
  await playlist.getByRole("button", { name: "Try again" }).press("Enter");
  await expect(grid).toHaveAttribute("aria-disabled", "false");
  expect(await old!.evaluate(el => el.isConnected)).toBe(false);
  await expect(pickerButton(app, "Selected playlist clip")).toHaveAccessibleName(/Beat/);
  expect(await mock.calls("arrangement_edit")).toHaveLength(0);
});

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
  test(`Playlist selections stay reachable below the rack ${mixer ? "after Mixer" : "on open"} at ${width}×${height}`, async ({ app }) => {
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
        const [panel, above] = await Promise.all([playlist.boundingBox(), app.locator(".panel-rack").boundingBox()]);
        return panel && above && above.height > 0 && above.y + above.height <= panel.y;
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
    // At 200% zoom the inspector can be taller than the panel. Keep the track
    // surface visible while the outer Playlist is scrolled past its toolbar.
    const tracks = playlist.locator(".playlist-scroll");
    await tracks.evaluate(el => {
      const panel = el.closest(".playlist")!;
      panel.scrollTop += el.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    });
    expect(await playlist.evaluate(panel => panel.scrollTop)).toBeGreaterThan(0);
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
