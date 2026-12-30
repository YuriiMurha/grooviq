import { patternChip as sourceFor } from "./patternHelpers";
import type { Locator, Page } from "@playwright/test";
import { colourDistance, expect, pixelsAt, project, soundsFor, test } from "./fixture";

const longPattern = project(["Kick"]);
longPattern.pattern.steps = 17;
test.use({ seed: { project: longPattern, files: soundsFor(["Kick"]) } });

const canvasFor = (page: Page) => page.getByRole("application", { name: "Playlist clips" });
const arrangementCommands = (cmd: string) => cmd.startsWith("arrangement_");
const mime = "application/x-grooviq-pattern";

async function openPlaylist(page: Page) {
  await expect(sourceFor(page)).toBeEnabled();
  await page.keyboard.press("F5");
  const canvas = canvasFor(page);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  const box = await canvas.boundingBox();
  if (!box || box.width < 450 || box.height < 60) throw new Error("Missing playlist input area");
  return { canvas, point: { x: box.x + 70, y: box.y + 40 } };
}

test("a click through the empty hint places the selected pattern once at narrow width", async ({ app, mock }) => {
  await app.setViewportSize({ width: 450, height: 720 });
  await expect(sourceFor(app)).toBeEnabled();
  await app.keyboard.press("F5");
  const canvas = canvasFor(app);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  const hint = app.locator(".playlist-empty");
  await expect(hint).toBeInViewport();
  const box = await hint.boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual((await canvas.boundingBox())!.y);
  await app.mouse.click(box!.x + 30, box!.y + 8);
  await expect(app.getByRole("region", { name: "Playlist", exact: true }).getByRole("status")).toHaveText("1 clips");
  const edits = await mock.calls("arrangement_edit");
  expect(edits).toHaveLength(1);
  expect(JSON.parse(String(edits[0].args.editsJson)).at(-1).content).toMatchObject({ type: "pattern", pattern: 0 });
});

// At 192 px per bar, x=70 snaps back to x=48. The 17-step pattern spans two bars, ending at x=432.
const samplePoints = [43, 55, 424, 440].map(x => ({ x, y: 55 }));
const paint = (canvas: Locator) => pixelsAt(canvas.page(), canvas, samplePoints);

async function expectTwoBars(canvas: Locator, background: number[][]) {
  await expect.poll(async () => {
    const pixels = await paint(canvas);
    return pixels.map((pixel, index) => colourDistance(pixel, background[index]) > 5);
  }, { message: "two bars occupy the snapped rectangle" })
    .toEqual([false, true, true, false]);
}

// Keep the browser's real drag for placement. A scripted drag lets the interruption
// cases deliver the old payload even after the browser would have ended the drag.
async function transferFrom(page: Page) {
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  await sourceFor(page).dispatchEvent("dragstart", { dataTransfer: transfer });
  return transfer;
}

async function protectedHover(page: Page, canvas: Locator, point: { x: number; y: number }) {
  const transfer = await page.evaluateHandle(type => {
    const data = new DataTransfer();
    data.setData(type, "");
    // Like a native dragover, the transfer exposes formats and no payload bytes.
    data.getData = () => "";
    return data;
  }, mime);
  await canvas.dispatchEvent("dragover", { dataTransfer: transfer, clientX: point.x, clientY: point.y });
  await transfer.dispose();
}

test("matches the two-bar ghost and placed clip in one edit, then undoes the drop", async ({ app, mock }) => {
  const { canvas, point } = await openPlaylist(app);
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  const emptyHint = playlist.locator(".playlist-empty");
  await expect(emptyHint).toBeVisible();
  const background = await paint(canvas);
  const before = (await mock.calls()).filter(({ cmd }) => arrangementCommands(cmd));
  const source = await sourceFor(app).boundingBox();
  if (!source) throw new Error("Missing drag source");
  await app.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await app.mouse.down();
  await app.mouse.move(point.x, point.y, { steps: 12 });
  // WebKit and Chromium can dispatch dragover on the next move after dragenter.
  await app.mouse.move(point.x + 1, point.y);
  await expectTwoBars(canvas, background);
  await expect(emptyHint).toBeHidden();
  expect((await mock.calls()).filter(({ cmd }) => arrangementCommands(cmd))).toEqual(before);

  await app.mouse.up();
  const status = playlist.getByRole("status");
  await expect(status).toHaveText("1 clips");
  const edits = await mock.calls("arrangement_edit");
  expect(edits).toHaveLength(1);
  expect(JSON.parse(String(edits[0].args.editsJson))).toEqual([
    { kind: "createTrack", name: "Track 1", color: 0 },
    { kind: "createClipOnCreatedTrack", trackOperation: 0, name: "Pattern 1", startTick: 960, muted: false,
      content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 7680 } },
  ]);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await expectTwoBars(canvas, background);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(status).toHaveText("0 clips");
  await expect(emptyHint).toBeVisible();
  expect(await mock.eval("m => m.state.project.arrangement.tracks")).toEqual([]);
  expect(await mock.calls("arrangement_edit")).toHaveLength(1);
});

test("clears the ghost on leave, Escape, dragend and switching to the mixer", async ({ app, mock }) => {
  const { canvas, point } = await openPlaylist(app);
  const background = await paint(canvas);
  const hover = () => protectedHover(app, canvas, point);
  const expectClear = () => expect.poll(() => paint(canvas)).toEqual(background);
  await hover();
  await expectClear();

  const first = await transferFrom(app);
  await hover();
  await expectTwoBars(canvas, background);
  await canvas.dispatchEvent("dragleave");
  await expectClear();
  await expect(app.getByRole("region", { name: "Playlist", exact: true }).locator(".playlist-empty")).toBeVisible();
  await hover();
  await expectTwoBars(canvas, background);
  await app.keyboard.press("Escape");
  await expectClear();
  await hover();
  await expectClear();
  await first.dispose();

  const second = await transferFrom(app);
  await hover();
  await expectTwoBars(canvas, background);
  await sourceFor(app).dispatchEvent("dragend", { dataTransfer: second });
  await expectClear();
  await hover();
  await expectClear();
  await second.dispose();

  const third = await transferFrom(app);
  await hover();
  await expectTwoBars(canvas, background);
  await app.keyboard.press("F9");
  await expect(canvas).toHaveCount(0);
  const reopened = await openPlaylist(app);
  await protectedHover(app, reopened.canvas, reopened.point);
  await expectClear();
  expect(await mock.calls("arrangement_edit")).toHaveLength(0);
  await third.dispose();
});

test("refuses a held pattern payload during and after project replacement", async ({ app, mock }) => {
  const { canvas, point } = await openPlaylist(app);
  const status = app.getByRole("region", { name: "Playlist", exact: true }).getByRole("status");
  const before = await mock.view();
  const background = await paint(canvas);
  const transfer = await transferFrom(app);
  expect(await transfer.evaluate((data, type) => JSON.parse(data.getData(type)), mime))
    .toEqual({ generation: before.generation, pattern: 0 });
  await protectedHover(app, canvas, point);
  await expectTwoBars(canvas, background);

  const drop = (dataTransfer: typeof transfer, target = point) => canvas.dispatchEvent("drop", {
    dataTransfer, clientX: target.x, clientY: target.y,
  });
  await mock.eval("m => m.holdCommand('project_new')");
  await app.keyboard.press("ControlOrMeta+n");
  await expect.poll(async () => (await mock.calls("project_new")).length).toBe(1);
  await expect.poll(() => paint(canvas)).toEqual(background);
  expect((await mock.view()).generation).toBe(before.generation);
  await drop(transfer);
  expect(await mock.calls("arrangement_edit")).toHaveLength(0);

  await mock.eval("m => m.releaseCommand('project_new')");
  await expect.poll(async () => (await mock.view()).generation).toBe(before.generation + 1);
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await expect(sourceFor(app)).toBeEnabled();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Missing replacement canvas");
  const target = { x: box.x + 70, y: box.y + 40 };
  await drop(transfer, target);
  await expect(status).toHaveText("0 clips");
  expect(await mock.calls("arrangement_edit")).toHaveLength(0);

  // The replacement reuses pattern 0. Its current payload still works without a preview.
  const current = await app.evaluateHandle(({ mime, generation }) => {
    const data = new DataTransfer();
    data.setData(mime, JSON.stringify({ generation, pattern: 0 }));
    return data;
  }, { mime, generation: before.generation + 1 });
  await drop(current, target);
  await expect(status).toHaveText("1 clips");
  const edits = await mock.calls("arrangement_edit");
  expect(edits).toHaveLength(1);
  expect(edits[0].args.generation).toBe(before.generation + 1);
  expect(JSON.parse(String(edits[0].args.editsJson))[1].content.lengthTicks).toBe(3840);
  await transfer.dispose();
  await current.dispose();
});

function crowdedSong(rows: number) {
  const song = project(["Kick"], {}, {
    nextId: 1000,
    arrangement: {
      tracks: Array.from({ length: rows }, (_, i) => ({ id: i + 2, name: "Lane " + (i + 1), color: 1, mute: false })),
      clips: Array.from({ length: rows }, (_, i) => ({
        id: i + 300, track: i + 2, name: "Neighbour " + (i + 1), startTick: 4800, muted: false,
        content: { type: "pattern" as const, pattern: 0, offsetTick: 0, lengthTicks: 3840 },
      })),
      audioAssets: [], loopRegion: null,
    },
  });
  song.pattern.steps = 17;
  return song;
}

test.describe("a gap shorter than the pattern", () => {
  test.use({ seed: { project: crowdedSong(1), files: soundsFor(["Kick"]) } });

  test("Enter, click and drop keep the full pattern on a free track with one Undo each", async ({ app, mock }) => {
    const { canvas, point } = await openPlaylist(app);
    const playlist = app.getByRole("region", { name: "Playlist", exact: true });
    const status = playlist.getByRole("status");
    const selection = playlist.getByRole("button", { name: /^Selected playlist clip:/ });
    const arrangement = () => mock.eval("m => m.state.project.arrangement");
    const original = await arrangement();
    const points = samplePoints.map(p => ({ ...p, y: p.y + 64 }));
    const pixels = () => pixelsAt(app, canvas, points);
    const background = await pixels();
    const twoBars = () => expect.poll(async () => (await pixels()).map((p, i) =>
      colourDistance(p, background[i]) > 5)).toEqual([false, true, true, false]);

    for (const action of ["Enter", "click", "drop"] as const) {
      const before = (await mock.calls("arrangement_edit")).length;
      if (action === "Enter") {
        await canvas.focus();
        await app.keyboard.press("ArrowRight");
        await app.keyboard.press("Enter");
      } else {
        const transfer = action === "drop" ? await transferFrom(app) : null;
        if (transfer) await protectedHover(app, canvas, point);
        else {
          await app.mouse.move(point.x, point.y);
          await app.mouse.down();
        }
        await twoBars();
        expect(await mock.calls("arrangement_edit")).toHaveLength(before);
        if (transfer) {
          await canvas.dispatchEvent("drop", { dataTransfer: transfer, clientX: point.x, clientY: point.y });
          await transfer.dispose();
        } else await app.mouse.up();
      }
      await expect(status).toContainText("No room on Lane 1. Placed on Track 2.");
      await expect(selection).toHaveAccessibleName("Selected playlist clip: Pattern 1 · Track 2 · 960 ticks");
      await twoBars();
      const calls = await mock.calls("arrangement_edit");
      expect(calls).toHaveLength(before + 1);
      expect(JSON.parse(String(calls.at(-1)!.args.editsJson))).toMatchObject([
        { kind: "createTrack" },
        { kind: "createClipOnCreatedTrack", trackOperation: 0, startTick: 960, content: { lengthTicks: 7680 } },
      ]);
      await app.keyboard.press("ControlOrMeta+z");
      await expect(status).toHaveText("1 clips");
      expect(await arrangement()).toEqual(original);
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
    }
  });

  test("dragging from the gap stays on the clicked track and stops at the next clip", async ({ app, mock }) => {
    const { canvas, point } = await openPlaylist(app);
    await app.mouse.move(point.x, point.y);
    await app.mouse.down();
    await app.mouse.move(point.x + 300, point.y, { steps: 4 });
    await app.mouse.up();
    await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(1);
    expect(JSON.parse(String((await mock.calls("arrangement_edit"))[0].args.editsJson))).toMatchObject([
      { kind: "createClip", track: 2, startTick: 960, content: { lengthTicks: 3840 } },
    ]);
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
  });
});

for (const rows of [8, 256]) test.describe(`a crowded Playlist with ${rows} tracks`, () => {
  test.use({ seed: { project: crowdedSong(rows), files: soundsFor(["Kick"]) } });

  test("the preview never scrolls and the result is revealed or explained", async ({ app, mock }) => {
    await app.setViewportSize({ width: 900, height: 560 });
    const { point } = await openPlaylist(app);
    const playlist = app.getByRole("region", { name: "Playlist", exact: true });
    const scroller = playlist.locator(".playlist-scroll");
    await app.mouse.move(point.x, point.y);
    await app.mouse.down();
    await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await scroller.evaluate(el => el.scrollTop)).toBe(0);
    await app.mouse.up();
    if (rows === 256) {
      await expect(playlist.getByRole("status")).toContainText("256 tracks");
      expect(await mock.calls("arrangement_edit")).toHaveLength(0);
      expect(await scroller.evaluate(el => el.scrollTop)).toBe(0);
    } else {
      await expect(playlist.getByRole("status")).toContainText("Placed on Track 9");
      await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ })).toBeInViewport({ ratio: 0.99 });
      await expect.poll(() => scroller.evaluate(el => el.scrollTop + el.clientHeight)).toBeGreaterThanOrEqual(rows * 64 + 60);
    }
  });
});

test.describe("a free track outside the viewport", () => {
  const song = crowdedSong(8);
  song.arrangement!.tracks.push({ id: 10, name: "Chorus", color: 3, mute: false });
  test.use({ seed: { project: song, files: soundsFor(["Kick"]) }, viewport: { width: 900, height: 560 } });

  for (const action of ["pencil", "drop"] as const) test(`${action} previews the destination before revealing the new clip`, async ({ app, mock }) => {
    const { canvas, point } = await openPlaylist(app);
    const playlist = app.getByRole("region", { name: "Playlist", exact: true });
    const scroller = playlist.locator(".playlist-scroll");
    const scrollTop = () => scroller.evaluate(el => el.scrollTop);
    const go = async (top: number) => {
      await scroller.evaluate((el, y) => { el.scrollTop = y; }, top);
      await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    };
    // Align the bottom of the ninth track's clip with the viewport. The
    // remaining space below the rack can now include an extra empty track.
    const height = await scroller.evaluate(el => el.clientHeight);
    await go(8 * 64 + 60 - height);
    const bottom = await scrollTop();
    expect(bottom).toBeGreaterThan(0);
    const samples = samplePoints.map(p => ({ ...p, y: p.y + 8 * 64 - bottom }));
    const background = await pixelsAt(app, canvas, samples);
    const expectSpan = () => expect.poll(async () => (await pixelsAt(app, canvas, samples))
      .map((pixel, i) => colourDistance(pixel, background[i]) > 5)).toEqual([false, true, true, false]);
    await go(0);
    const transfer = action === "drop" ? await transferFrom(app) : null;
    if (transfer) await protectedHover(app, canvas, point);
    else {
      await app.mouse.move(point.x, point.y);
      await app.mouse.down();
    }
    const indicator = playlist.getByText(/Place on Chorus/);
    await expect(indicator).toBeInViewport({ ratio: 0.99 });
    expect(await scrollTop()).toBe(0);
    // The first few visible pixels cannot yet identify the destination.
    await go(bottom - 40);
    await expect(indicator).toBeInViewport({ ratio: 0.99 });
    // Inspect the actual offscreen ghost, then return to the press before release.
    await go(bottom);
    await expect(indicator).toBeHidden();
    await expectSpan();
    await go(0);
    await expect(indicator).toBeVisible();
    expect(await mock.calls("arrangement_edit")).toHaveLength(0);
    if (transfer) {
      await canvas.dispatchEvent("drop", { dataTransfer: transfer, clientX: point.x, clientY: point.y });
      await transfer.dispose();
    } else await app.mouse.up();

    const status = playlist.getByRole("status");
    const notice = "No room on Lane 1. Placed on Chorus.";
    await expect(status).toHaveText(notice);
    await expect(indicator).toBeHidden();
    await expect(playlist.getByRole("button", { name: /^Selected playlist clip:/ })).toHaveAccessibleName(
      "Selected playlist clip: Pattern 1 · Track 9 · 960 ticks");
    await expect.poll(() => scroller.evaluate(el =>
      el.scrollTop <= 8 * 64 + 18 && el.scrollTop + el.clientHeight >= 8 * 64 + 60,
    ), { message: "the entire placed clip is visible" }).toBe(true);
    await expectSpan();
    await playlist.getByRole("button", { name: "Select", exact: true }).click();
    await expect(status).toHaveText(notice);
    await playlist.getByRole("button", { name: "Mute selected clip", exact: true }).click();
    await expect(status).toHaveText("9 clips");
    expect(await mock.calls("arrangement_edit")).toHaveLength(2);
  });
});
