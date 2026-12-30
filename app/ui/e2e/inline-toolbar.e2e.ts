import type { Page } from "@playwright/test";
import { colourDistance, expect, pixelsAt, presetValues, project, soundsFor, test } from "./fixture";
import { at, lane, nextFrame, settled, stats } from "./rollHelpers";

const names = ["Kick", "Snare", "Closed hat", "Open hat", "Clap", "Percussion", "Bass"];
const beat = project(names, { 1: [0, 6, 8, 11], 2: [4, 12], 3: [0, 2, 4, 6, 8, 10, 12, 14], 4: [2, 10], 5: [12], 6: [3, 7, 10, 15] },
  { name: "After Hours", bpm: 116, playMode: "pattern" });
beat.pattern.name = "Main beat";
Object.assign(beat.channels[6], { kind: "synth", sample: null, preset: "Sub Bass", synth: presetValues("Sub Bass") });
beat.pattern.notes.push({ channel: 7, tick: 0, length: 800, velocity: 0.65, key: 48 },
  { channel: 7, tick: 1440, length: 360, velocity: 0.72, key: 44 });
test.use({ seed: { project: beat, files: soundsFor(names), audioLog: [] }, reducedMotion: "reduce" });

async function openNotes(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await page.getByRole("button", { name: /^Bass Sub Bass/ }).press("F7");
  await expect(page.getByRole("group", { name: "Piano roll note grid" })).toBeFocused();
  await settled(page);
}

// The roll and step grid have separate paint queues. Check real pixels without
// scrolling the rack to bring the entire canvas into a locator screenshot.
async function snareContrast(page: Page) {
  const snare = await page.getByRole("button", { name: /^Snare Snare/ }).boundingBox();
  const grid = await page.getByLabel("Piano roll notes", { exact: true }).boundingBox();
  if (!snare || !grid) throw new Error("Missing Snare or note grid");
  const point = (step: number) => ({
    x: grid.x + (step + 0.5) * (grid.width + 5) / 16 - 2.5,
    y: snare.y + snare.height / 2,
  });
  const [hit, rest] = await pixelsAt(page, page.locator(".app"), [point(4), point(5)]);
  return colourDistance(hit, rest);
}

const geometry = (page: Page) => page.evaluate(() => {
  const box = (selector: string) => {
    const r = document.querySelector(selector)!.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height];
  };
  const rack = document.querySelector(".panel-rack")!;
  const tracks = document.querySelector(".playlist-scroll")!;
  const playlist = document.querySelector(".playlist")!;
  return {
    toolbar: box(".toolbar"), rack: box(".panel-rack"), editor: box(".inline-notes"),
    notes: box(".roll-wrap"), playlist: box(".playlist"),
    scroll: rack.scrollHeight - rack.clientHeight,
    visibleTrack: Math.min(tracks.clientHeight, playlist.getBoundingClientRect().bottom - tracks.getBoundingClientRect().top),
  };
});

for (const [width, height] of [[900, 560], [1280, 800]]) {
  test(`all transport controls remain reachable at ${width} × ${height}`, async ({ app, browserName }, info) => {
    await openNotes(app, width, height);
    const first = await snareContrast(app);
    await info.attach("Snare contrast after resize", { body: String(first), contentType: "text/plain" });
    try {
      if (browserName === "chromium" && width === 1280) {
        expect(first, "the first presented frame after settling must contain the Snare hit").toBeGreaterThan(80);
      }
      await expect.poll(() => snareContrast(app), { message: "the painted Snare hit must be visible beside its rest" })
        .toBeGreaterThan(80);
    } finally {
      await app.screenshot({ path: info.outputPath(`transport-${width}.png`), scale: "css" });
    }
    await info.attach("workspace geometry", { body: JSON.stringify(await geometry(app)), contentType: "application/json" });
    const grips = await app.getByRole("separator", { name: "Notes height" }).all();
    for (const control of [app.getByLabel("Piano roll notes", { exact: true }), app.getByLabel("Velocity lane", { exact: true }), ...grips]) {
      await expect(control).toBeVisible();
      expect(await control.evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), "the step grid must leave editor controls reachable").toBe(true);
    }
    const bar = app.locator(".toolbar");
    const clipped = await bar.locator(".project-name-text, .save-state, .chip-name").evaluateAll(elements =>
      elements.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent));
    expect(clipped, "the current project, save state and short device name should fit").toEqual([]);
    await expect(bar.getByRole("button", { name: "Play", exact: true })).toBeInViewport({ ratio: 0.99 });
    await expect(bar.getByRole("button", { name: "Record", exact: true })).toBeInViewport({ ratio: 0.99 });
    const tools = app.getByRole("toolbar", { name: "Piano roll tools" });
    const more = tools.getByRole("button", { name: /^More/ });
    await expect(more).toBeVisible();
    for (const scale of [1, 2]) {
      if (scale === 2) await app.addStyleTag({ content: ".rack-head .roll-tool, .rack-head .roll-snap * { font-size: 22px !important; }" });
      await expect.poll(() => tools.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll("button")).filter(button => !button.closest("[inert]")).filter(button => {
          const r = button.getBoundingClientRect();
          return r.left < bounds.left - 1 || r.right > bounds.right + 1 ||
            !button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }).map(el => el.getAttribute("aria-label") ?? el.textContent);
      })).toEqual([]);
      await more.press("ArrowDown");
      const popup = app.getByRole("menu", { name: "More note tools" });
      await expect(popup.getByRole("menuitem").first()).toBeFocused();
      await app.keyboard.press("Escape");
      await expect(more).toBeFocused();
    }
  });
}

test("the overflow menu opens a chord picker by pointer and shows the active chord", async ({ app }, info) => {
  await openNotes(app, 900, 560);
  const more = app.getByRole("button", { name: /^More/ });
  await expect(more).not.toHaveAccessibleName(/Ghost notes|Velocity|Draw/);
  await more.click();
  await app.getByRole("menuitem", { name: "Chord", exact: true }).click();
  const dialog = app.getByRole("dialog", { name: "Chord" });
  await dialog.getByRole("button", { name: /^Chord:/ }).click();
  await dialog.getByRole("option", { name: "Major", exact: true }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(more).toBeFocused();
  await expect(more).toHaveAccessibleName(/Chord/);
  await more.click();
  await expect(app.getByRole("menuitem", { name: "Chord", exact: true })).toBeInViewport({ ratio: 0.99 });
  await app.screenshot({ path: info.outputPath("more-900.png"), scale: "css" });
});

test("widening past the last group closes More and the next Escape closes Notes", async ({ app }) => {
  await openNotes(app, 900, 560);
  const tools = app.getByRole("toolbar", { name: "Piano roll tools" });
  await tools.getByRole("button", { name: /^More/ }).click();
  await expect(app.getByRole("menu", { name: "More note tools" })).toBeVisible();
  await app.setViewportSize({ width: 2400, height: 900 });
  await expect(tools.getByRole("button", { name: "Draw", exact: true })).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(tools).toBeHidden();
});

test("seven channels and one full track fit throughout playback and resizing", async ({ app, mock }) => {
  await openNotes(app, 900, 560);
  const initial = await geometry(app);
  expect(initial.scroll).toBe(0);
  expect(initial.notes[3]).toBeGreaterThanOrEqual(112);
  expect(initial.visibleTrack).toBeGreaterThanOrEqual(64);
  await expect(app.getByRole("separator", { name: "Notes height" })).toBeVisible();
  await expect.poll(() => snareContrast(app)).toBeGreaterThan(80);
  await expect(app.getByRole("button", { name: /^Kick Kick/ })).toBeInViewport({ ratio: 0.99 });
  await expect(app.getByRole("button", { name: /^Bass Sub Bass/ })).toBeInViewport({ ratio: 0.99 });
  await app.keyboard.press("Space");
  await expect.poll(async () => (await mock.calls("transport_play")).length).toBe(1);
  for (let frame = 0; frame < 4; frame++) {
    await nextFrame(app);
    expect(await geometry(app)).toEqual(initial);
  }
  await app.keyboard.press("Space");
  await expect.poll(async () => (await mock.calls("transport_stop")).length).toBe(1);
  for (const [width, height] of [[900, 640], [1280, 800], [900, 560]]) {
    await app.setViewportSize({ width, height });
    await settled(app);
    if (height === 560) expect(await geometry(app)).toEqual(initial);
    expect((await geometry(app)).scroll).toBe(0);
    expect((await geometry(app)).visibleTrack).toBeGreaterThanOrEqual(64);
  }
});

test("F7 returns focus to the channel and a closed roll releases its context", async ({ app }) => {
  await openNotes(app, 1280, 800);
  const canvas = app.getByLabel("Piano roll notes", { exact: true });
  const handle = await canvas.evaluateHandle((el: HTMLCanvasElement) => {
    const gl = el.getContext("webgl2");
    return { el, gl, canLose: !!gl?.getExtension("WEBGL_lose_context") };
  });
  const next = app.getByRole("button", { name: /^Snare Snare/ });
  await next.focus();
  await expect(next).toHaveAttribute("aria-current", "true");
  expect(await canvas.evaluate((el, h) => h.el === el && !h.gl?.isContextLost(), handle)).toBe(true);
  await app.keyboard.press("F7");
  await expect(canvas).toHaveCount(0);
  await expect(next).toBeFocused();
  if (await handle.evaluate(h => h.canLose)) await expect.poll(() => handle.evaluate(h => h.gl?.isContextLost())).toBe(true);
  await handle.dispose();
});

test("a preset step sends one edit and Escape cancels a held control", async ({ app, mock }) => {
  await openNotes(app, 1280, 800);
  const preset = async () => (await mock.view()).channels[6].preset;
  await app.getByRole("button", { name: "Next preset" }).click();
  await expect.poll(preset).toBe("Reese");
  expect(await mock.calls("project_edit")).toHaveLength(1);
  const drive = app.getByRole("slider", { name: "Filter drive" });
  const before = await drive.getAttribute("aria-valuenow");
  const r = (await drive.boundingBox())!;
  await app.mouse.move(r.x + 8, r.y + 8);
  await app.mouse.down();
  await app.mouse.move(r.x + 8, r.y - 28, { steps: 4 });
  await expect(drive).not.toHaveAttribute("aria-valuenow", before!);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(drive).toHaveAttribute("aria-valuenow", before!);
  expect(await mock.calls("project_edit")).toHaveLength(1);
});

test("the grip stays under the pointer across the density change and Escape cancels the drag", async ({ app }) => {
  await openNotes(app, 1280, 800);
  const before = await geometry(app);
  const grip = app.getByRole("separator", { name: "Notes height" });
  const box = (await grip.boundingBox())!;
  const center = box.x + box.width / 2;
  await app.mouse.move(center, box.y + 4);
  await app.mouse.down();
  for (const dy of [1, 8, 24, 6, 1]) {
    await app.mouse.move(center, box.y + 4 + dy);
    await expect.poll(async () => (await grip.boundingBox())?.y).toBe(box.y + dy);
    expect((await geometry(app)).playlist[1]).toBe(before.playlist[1]);
  }
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect.poll(() => geometry(app)).toEqual(before);
  await app.keyboard.press("F7");
  await expect(app.getByRole("button", { name: /^Bass Sub Bass/ })).toBeFocused();
});

test.describe("long patterns", () => {
  const long = structuredClone(beat);
  long.pattern.steps = 128;
  test.use({ seed: { project: long, files: soundsFor(names) } });

  for (const target of ["note", "velocity"]) test(`playback waits for a held ${target} before paging both grids`, async ({ app, mock }) => {
    await openNotes(app, 1280, 800);
    const rack = app.locator(".rack-grid");
    const left = () => rack.evaluate(el => el.scrollLeft);
    const offset = async () => { const { view } = await stats(app); return view.scrollTick * view.tickPx; };
    const note = await at(app, 120, 48);
    const bar = (await lane(app).boundingBox())!;
    const x = target === "note" ? note.x : bar.x + 2;
    const y = target === "note" ? note.y : bar.y + bar.height * 0.35;
    await app.mouse.move(x, y);
    await app.mouse.down();
    try {
      await app.mouse.move(x, y + 14);
      await mock.eval("m => { m.pauseLive(true); m.state.transport.playing = true; m.hold(63 * 240); m.injectLive(true); }");
      await nextFrame(app);
      expect(await left()).toBe(0);
      expect(await offset()).toBe(0);
    } finally { await app.mouse.up(); }
    // The transport stays on the same step. A second hit must not be needed.
    await expect.poll(left).toBeGreaterThan(0);
    await expect.poll(offset).toBeCloseTo(await left(), 1);
    await expect.poll(() => mock.calls("notes_edit")).toHaveLength(1);
    await mock.eval("m => { m.state.transport.playing = false; m.injectLive(false); }");
  });

  test("resizing with the focused note on page one keeps the rack and Notes on page two", async ({ app }) => {
    await openNotes(app, 1280, 800);
    await app.keyboard.press("ArrowRight");
    const rack = app.locator(".rack-grid");
    await rack.evaluate(el => el.scrollTo(736, 0));
    const left = await rack.evaluate(el => el.scrollLeft);
    expect(left).toBeGreaterThan(700);
    const offset = async () => { const { view } = await stats(app); return view.scrollTick * view.tickPx; };
    await expect.poll(offset).toBeCloseTo(left, 1);
    await app.setViewportSize({ width: 1280, height: 900 });
    await settled(app);
    expect(await offset()).toBeCloseTo(left, 1);
    await rack.evaluate(el => el.scrollTo(450, 0));
    await expect.poll(offset).toBeCloseTo(450, 1);
  });
});

test("the More tooltip follows the moved button", async ({ app }, info) => {
  await openNotes(app, 1280, 800);
  const tools = app.getByRole("toolbar", { name: "Piano roll tools" });
  const more = tools.getByRole("button", { name: /^More/ });
  await more.hover();
  const tip = app.getByRole("tooltip");
  await expect(tip).toContainText("More note tools");
  const button = (await more.boundingBox())!;
  expect(button.x - (await tools.boundingBox())!.x).toBeGreaterThan(100);
  await expect.poll(async () => {
    const box = (await tip.boundingBox())!;
    return Math.abs(box.x + box.width / 2 - button.x - button.width / 2);
  }).toBeLessThan(3);
  await info.attach("more-1280.png", { body: await app.screenshot({ scale: "css" }), contentType: "image/png" });
});
