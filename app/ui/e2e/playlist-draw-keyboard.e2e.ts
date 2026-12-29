import { patternChip } from "./patternHelpers";
import type { Page } from "@playwright/test";
import type { ArrangementPage } from "../src/api/arrangement";
import { expect, project, soundsFor, test } from "./fixture";

test.use({ seed: { project: project(["Kick"], { 1: [0, 4, 8, 12] }), files: soundsFor(["Kick"]) } });

function arrangement(page: Page): Promise<ArrangementPage> {
  return page.evaluate(() => (window as unknown as {
    __TAURI_INTERNALS__: { invoke: (command: string, args: Record<string, unknown>) => Promise<ArrangementPage> };
  }).__TAURI_INTERNALS__.invoke("arrangement_view", { offset: 0, limit: 256 }));
}

async function openPlaylist(page: Page) {
  await expect(patternChip(page)).toHaveAttribute("aria-busy", "false");
  await page.keyboard.press("F5");
  const playlist = page.getByRole("region", { name: "Playlist", exact: true });
  const canvas = playlist.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  return { playlist, canvas };
}

for (const [beats, unit, steps, bars] of [
  [4, 4, 16, 1], [4, 4, 24, 2], [4, 4, 64, 4],
  [7, 8, 16, 2], [7, 8, 24, 2], [7, 8, 64, 5],
]) test.describe(`Draw ${steps} steps in ${beats}/${unit}`, () => {
  const song = project(["Kick"], { 1: [0, steps - 1] }, { timeSignature: { beats, unit } });
  song.pattern.steps = steps;
  test.use({ seed: { project: song, files: soundsFor(["Kick"]) } });

  if (steps === 64 && beats === 4) test("a wobble across the midpoint keeps the full pattern until a half-snap drag", async ({ app }) => {
    const { canvas } = await openPlaylist(app);
    const box = await canvas.boundingBox();
    if (!box) throw new Error("No Playlist canvas");
    const y = box.y + 38;
    for (const [moves, lengthTicks] of [[[26], 15360], [[48], 960], [[144, 22], 15360]] as const) {
      // The midpoint between the first two snap lines is x=24.
      await app.mouse.move(box.x + 22, y);
      await app.mouse.down();
      for (const x of moves) await app.mouse.move(box.x + x, y);
      await app.mouse.up();
      await expect.poll(async () => (await arrangement(app)).clips).toMatchObject([{ startTick: 0, content: { lengthTicks } }]);
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => (await arrangement(app)).total).toBe(0);
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
    }
  });

  test("Enter and click fit the pattern, right drag sets the end, each with one Undo", async ({ app, mock }) => {
    const { canvas } = await openPlaylist(app);
    const bar = beats * 3840 / unit;
    const checkAndUndo = async (lengthTicks: number) => {
      await expect.poll(async () => (await arrangement(app)).clips).toMatchObject([
        { startTick: bar / 4, content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks } },
      ]);
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => await arrangement(app)).toMatchObject({ tracks: [], clips: [] });
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
    };
    await canvas.focus();
    await app.keyboard.press("ArrowRight");
    await app.keyboard.press("Enter");
    await checkAndUndo(bars * bar);

    const box = await canvas.boundingBox();
    if (!box) throw new Error("No Playlist canvas");
    const y = box.y + 38;
    await app.mouse.click(box.x + 65, y);
    await checkAndUndo(bars * bar);
    // 192 pixels per bar. Begin off-grid so moving the start would be observable.
    await app.mouse.move(box.x + 65, y);
    await app.mouse.down();
    await app.mouse.move(box.x + 48 + 288, y, { steps: 4 });
    await app.mouse.up();
    await checkAndUndo(3 * bar / 2);
    expect(await mock.calls("arrangement_edit")).toHaveLength(3);
  });
});

test.describe("near the song boundary", () => {
  const song = project(["Kick"], {}, { nextId: 4, arrangement: {
    tracks: [{ id: 2, name: "Beat", color: 2, mute: false }],
    clips: [{ id: 3, name: "Tail", track: 2, startTick: 38_400_000 - 30_720, muted: false,
      content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 960 } }],
    audioAssets: [], loopRegion: null,
  } });
  song.pattern.steps = 128;
  test.use({ seed: { project: song, files: soundsFor(["Kick"]) } });

  test("Enter selects the occupied start when the pattern would run past the end", async ({ app, mock }) => {
    const { playlist, canvas } = await openPlaylist(app);
    await playlist.locator(".playlist-scroll").evaluate(el => { el.scrollLeft = el.scrollWidth; });
    await expect(playlist.getByRole("group", { name: "Playlist loop ruler" }).getByText("10000", { exact: true })).toBeVisible();
    await canvas.focus();
    await app.keyboard.press("Enter");
    await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ })).toHaveAccessibleName(/Tail/);
    expect(await mock.calls("arrangement_edit")).toHaveLength(0);
  });
});

test("Draw places the first clip from the single grid stop and edits the cursor cell", async ({ app, mock }) => {
  const { playlist, canvas } = await openPlaylist(app);
  const cursor = playlist.locator(".playlist-draw-cursor");
  const scroller = playlist.locator(".playlist-scroll");
  const initial = await arrangement(app);
  expect(initial.tracks).toEqual([]);
  expect(initial.clips).toEqual([]);
  await app.screenshot({ path: test.info().outputPath("playlist-draw-before.png"), scale: "css" });
  await playlist.getByRole("group", { name: "Playlist loop ruler" }).focus();
  await app.keyboard.press("Tab");
  await expect(canvas).toBeFocused();
  await expect(cursor).toBeVisible();
  await app.keyboard.press("Tab");
  await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ })).toBeFocused();
  await expect(cursor).toHaveCount(0);
  await app.keyboard.press("Shift+Tab");
  await expect(canvas).toBeFocused();
  await app.keyboard.press("ArrowRight");
  await expect.poll(async () => {
    const [cell, grid] = await Promise.all([cursor.boundingBox(), canvas.boundingBox()]);
    return cell && grid && { left: cell.x - grid.x, width: cell.width, top: cell.y - grid.y };
  }).toEqual({ left: 48, width: 48, top: 18 });
  await app.keyboard.press("Enter");
  await expect.poll(async () => (await arrangement(app)).total).toBe(1);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  const placed = await arrangement(app);
  const first = placed.clips[0];
  expect(placed.tracks).toHaveLength(1);
  expect(first).toMatchObject({ name: "Pattern 1", track: placed.tracks[0].id, startTick: 960, muted: false,
    content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 3840 } });
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
  await app.keyboard.press("ArrowDown");
  await app.keyboard.press("Enter");
  await expect.poll(async () => (await arrangement(app)).total).toBe(2);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  const second = await arrangement(app);
  expect(second.tracks).toHaveLength(2);
  expect(second.clips[1]).toMatchObject({ track: second.tracks[1].id, startTick: 960, content: first.content });
  await app.keyboard.press("ArrowUp");
  await app.keyboard.press("Enter");
  await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ }))
    .toHaveAccessibleName("Selected playlist clip: Pattern 1 · Track 1 · 960 ticks");
  expect(await mock.calls("arrangement_edit")).toHaveLength(2);
  await app.keyboard.press("Shift+ArrowRight");
  await expect.poll(async () => (await arrangement(app)).clips[0].content).toEqual({
    type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 4800,
  });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await app.keyboard.press("ArrowLeft");
  await app.keyboard.press("Delete");
  expect(await mock.calls("arrangement_edit")).toHaveLength(3);
  expect((await arrangement(app)).clips.map(clip => clip.id)).toEqual([first.id, second.clips[1].id]);
  await app.keyboard.press("ArrowRight");
  await expect(cursor).toBeVisible();
  await app.screenshot({ path: test.info().outputPath("playlist-draw-desktop.png"), scale: "css" });
  await app.setViewportSize({ width: 900, height: 560 });
  // Wait for the renderer to adopt the narrow viewport before capturing its overlay.
  await expect.poll(() => canvas.evaluate(element => element instanceof HTMLCanvasElement &&
    element.width === Math.round(element.clientWidth * devicePixelRatio) &&
    element.height === Math.round(element.clientHeight * devicePixelRatio))).toBe(true);
  await expect(cursor).toBeInViewport();
  await app.screenshot({ path: test.info().outputPath("playlist-draw-900x560.png"), scale: "css" });

  const box = await canvas.boundingBox();
  if (!box) throw new Error("No Playlist canvas");
  await app.mouse.move(box.x + 180, box.y + 32);
  await app.mouse.wheel(650, 0);
  await expect.poll(() => scroller.evaluate(element => element.scrollLeft)).toBeGreaterThan(200);
  await expect(cursor).not.toBeInViewport();
  await app.keyboard.press("ArrowRight");
  await expect.poll(() => scroller.evaluate(element => element.scrollLeft)).toBeLessThanOrEqual(96);
  await expect(cursor).toBeInViewport();
  await app.keyboard.press("Escape");
  await expect(cursor).toHaveCount(0);
  await app.keyboard.press("Delete");
  await expect.poll(async () => (await arrangement(app)).clips).toEqual([second.clips[1]]);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await arrangement(app)).clips.map(clip => clip.id)).toEqual([first.id, second.clips[1].id]);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await app.keyboard.press("ArrowRight");
  await expect(cursor).toBeVisible();
  await app.keyboard.press("ArrowDown");
  await app.keyboard.press("ArrowUp");
  await app.keyboard.press("ArrowLeft");
  await app.keyboard.press("Delete");
  await expect.poll(async () => (await arrangement(app)).clips).toEqual([second.clips[1]]);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await arrangement(app)).clips[0].id).toBe(first.id);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await app.keyboard.press("Space");
  await expect.poll(async () => (await mock.calls("transport_play")).length).toBe(1);
  await app.keyboard.press("Space");
  await expect.poll(async () => (await mock.calls("transport_stop")).length).toBe(1);
});

test("pointer Select to Draw preserves the selected clip Backspace handoff", async ({ app, mock }) => {
  const { playlist, canvas } = await openPlaylist(app);
  const cursor = playlist.locator(".playlist-draw-cursor");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("No Playlist canvas");
  for (const x of [65, 305]) {
    const before = (await arrangement(app)).total;
    await app.mouse.click(box.x + x, box.y + 40);
    await expect.poll(async () => (await arrangement(app)).total).toBe(before + 1);
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
  }
  const before = await arrangement(app);
  await app.keyboard.press("ArrowRight");
  await expect(cursor).toBeVisible();

  await playlist.getByRole("button", { name: "Select", exact: true }).click();
  await app.mouse.click(box.x + 325, box.y + 40);
  await expect(canvas).toBeFocused();
  // Select keeps the existing selection nudge.
  await app.keyboard.press("ArrowRight");
  await expect.poll(async () => (await arrangement(app)).clips[1].startTick).toBe(6720);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await playlist.getByRole("button", { name: "Draw", exact: true }).click();
  await app.keyboard.press("Backspace");
  await expect.poll(async () => (await arrangement(app)).clips).toEqual([before.clips[0]]);
  await expect(canvas).toBeFocused();
  await expect(cursor).toHaveCount(0);
  expect(await mock.calls("arrangement_edit")).toHaveLength(4);
});

test("restored focus preserves the pointer-selected clip as the Backspace target", async ({ app, mock }) => {
  const { playlist, canvas } = await openPlaylist(app);
  const cursor = playlist.locator(".playlist-draw-cursor");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("No Playlist canvas");
  for (const [index, x] of [12, 305].entries()) {
    await app.mouse.click(box.x + x, box.y + 40);
    await expect.poll(async () => (await arrangement(app)).total).toBe(index + 1);
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
  }
  const [first, second] = (await arrangement(app)).clips;
  expect(first.startTick).toBe(0);
  expect(second.startTick).toBeGreaterThan(first.startTick);

  const selection = playlist.getByRole("button", { name: /^Selected playlist clip:/ });
  const closeMethods = ["button", "escape", "cancel-import"] as const;
  for (const close of closeMethods) {
    await app.mouse.click(box.x + 320, box.y + 40);
    await expect(canvas).toBeFocused();
    await expect(selection).toHaveAccessibleName(`Selected playlist clip: Pattern 1 · Track 1 · ${second.startTick} ticks`);
    if (close === "cancel-import") {
      // Tab leaves the grid before cancellation restores focus programmatically.
      await app.keyboard.press("Tab");
      await expect(selection).toBeFocused();
      const audio = "/qa/audio/cancelled.wav";
      await mock.holdAudioRead(audio);
      await mock.dropAudio(audio, { x: box.x + 60, y: box.y + 32 });
      await playlist.getByRole("button", { name: "Cancel audio import", exact: true }).press("Enter");
      await expect.poll(async () => (await mock.calls("audio_cancel_ticket")).length).toBe(1);
      await mock.releaseAudioRead(audio);
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
    } else {
      await app.keyboard.press("ControlOrMeta+r");
      const dialog = app.getByRole("dialog", { name: "Export WAV", exact: true });
      await expect(dialog).toBeVisible();
      if (close === "button") await dialog.getByRole("button", { name: "Close", exact: true }).click();
      else await app.keyboard.press("Escape");
    }
    await expect(canvas).toBeFocused();
    await expect(cursor).toHaveCount(0);
    await app.keyboard.press("Backspace");
    await expect.poll(async () => (await arrangement(app)).clips).toEqual([first]);
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await arrangement(app)).clips).toEqual([first, second]);
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
  }
  await app.mouse.click(box.x + 320, box.y + 40);
  await playlist.getByRole("group", { name: "Playlist loop ruler" }).focus();
  await app.keyboard.press("Tab");
  await expect(canvas).toBeFocused();
  await expect(cursor).toBeVisible();
});

test("keyboard Draw does not queue through an admitted edit or carry a cell into New", async ({ app, mock }) => {
  const { playlist, canvas } = await openPlaylist(app);
  const cursor = playlist.locator(".playlist-draw-cursor");
  const { generation } = await arrangement(app);
  await canvas.focus();
  await app.keyboard.press("ArrowRight");
  await app.keyboard.press("ArrowRight");
  await mock.eval("m => m.holdCommand('arrangement_edit')");
  await app.keyboard.press("Enter");
  await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(1);
  await app.keyboard.press("ArrowRight");
  await app.keyboard.press("Enter");
  await app.keyboard.press("Backspace");
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
  expect((await arrangement(app)).clips).toEqual([]);
  await mock.eval("m => m.releaseCommand('arrangement_edit')");
  await expect.poll(async () => (await arrangement(app)).clips[0]?.startTick).toBe(1920);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");

  await mock.eval("m => m.holdCommand('project_new')");
  await app.keyboard.press("ControlOrMeta+n");
  await app.getByRole("button", { name: "Don't save", exact: true }).click();
  await expect.poll(async () => (await mock.calls("project_new")).length).toBe(1);
  await expect(cursor).toHaveCount(0);
  await app.keyboard.press("Enter");
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
  await mock.eval("m => m.releaseCommand('project_new')");
  await expect.poll(async () => (await arrangement(app)).generation).toBe(generation + 1);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await expect(cursor).toHaveCount(0);
  expect((await arrangement(app)).clips).toEqual([]);

  await playlist.getByRole("group", { name: "Playlist loop ruler" }).focus();
  await app.keyboard.press("Tab");
  await expect(canvas).toBeFocused();
  await app.keyboard.press("Enter");
  await expect.poll(async () => (await arrangement(app)).clips[0]?.startTick).toBe(0);
  expect(await mock.calls("arrangement_edit")).toHaveLength(2);
});

test.describe("occupied Draw cells", () => {
  test.use({ seed: { project: project(["Kick"], {}, { nextId: 9, arrangement: {
    tracks: [{ id: 2, name: "Media", color: 2, mute: false }],
    clips: [
      { id: 4, name: "Generated audio", track: 2, startTick: 0, muted: false, content: {
        type: "audio", asset: 3, sourceStart: 0, sourceEnd: 4000, gain: 1, reverse: false, fadeIn: 0, fadeOut: 0,
      } },
      { id: 5, name: "Volume curve", track: 2, startTick: 1920, muted: false, content: {
        type: "automation", target: { type: "channelVolume", channel: 1 }, priority: 8, offsetTick: 4800, lengthTicks: 3840,
        points: [{ tick: 4800, value: 0.75, mode: "hold" }, { tick: 6240, value: 1.25, mode: "linear" }],
      } },
    ],
    audioAssets: [{ id: 3, sample: { path: "generated.wav", file: null }, sourceRate: 8000, sourceFrames: 6000,
      originalTempo: null, originalKey: null }],
    loopRegion: null,
  } }), files: soundsFor(["Kick"]) } });

  test("a click in the gap that snaps onto an automation clip never layers a pattern over it", async ({ app, mock }) => {
    const { playlist, canvas } = await openPlaylist(app);
    // Audio ends at x=48, automation starts at x=96.
    await canvas.click({ position: { x: 87, y: 38 } });
    await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ }))
      .toHaveAccessibleName("Selected playlist clip: Volume curve · Track 1 · 1920 ticks");
    expect(await mock.calls("arrangement_edit")).toHaveLength(0);
    expect((await arrangement(app)).total).toBe(2);
  });

  test("selects audio and resizes unselected automation with the existing clip limits", async ({ app, mock }) => {
    const { playlist, canvas } = await openPlaylist(app);
    const selection = playlist.getByRole("button", { name: /^Selected playlist clip:/ });
    await canvas.focus();
    await app.keyboard.press("Enter");
    await expect(selection).toHaveAccessibleName("Selected playlist clip: Generated audio · Track 1 · 0 ticks");
    expect(await mock.calls("arrangement_edit")).toHaveLength(0);
    await app.keyboard.press("Shift+ArrowRight");
    await expect.poll(async () => (await arrangement(app)).clips[0].content).toMatchObject({ type: "audio", sourceStart: 0, sourceEnd: 6000 });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await app.keyboard.press("ArrowRight");
    await app.keyboard.press("ArrowRight");
    await expect.poll(async () => (await mock.calls("arrangement_curve")).length).toBe(1);
    await expect(playlist.getByText("Automation points unavailable for resizing", { exact: false })).toHaveCount(0);
    await app.keyboard.press("Shift+ArrowLeft");
    await expect.poll(async () => (await arrangement(app)).clips[1].content).toMatchObject({
      type: "automation", offsetTick: 4800, lengthTicks: 2880, pointCount: 2,
    });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await expect(selection).toHaveAccessibleName("Selected playlist clip: Generated audio · Track 1 · 0 ticks");
    await app.keyboard.press("Enter");
    await expect(selection).toHaveAccessibleName("Selected playlist clip: Volume curve · Track 1 · 1920 ticks");
    await app.keyboard.press("Backspace");
    await expect.poll(async () => (await arrangement(app)).clips.map(clip => clip.id)).toEqual([4]);
    expect(await mock.calls("arrangement_edit")).toHaveLength(3);
  });
});
