import type { Page } from "@playwright/test";
import { expect, presetValues, project, soundsFor, test } from "./fixture";
import { nextFrame, settled } from "./rollHelpers";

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
  test(`all transport controls remain reachable at ${width} × ${height}`, async ({ app }, info) => {
    await openNotes(app, width, height);
    await app.screenshot({ path: info.outputPath(`transport-${width}.png`), scale: "css" });
    await info.attach("workspace geometry", { body: JSON.stringify(await geometry(app)), contentType: "application/json" });
    const bar = app.locator(".toolbar");
    const controls = bar.locator("button:enabled, input:enabled");
    const count = await controls.count();
    expect(count).toBeGreaterThanOrEqual(12);
    await controls.first().focus();
    for (let i = 0; i < count; i++) {
      const control = controls.nth(i);
      await expect(control).toBeFocused();
      await expect(control).toHaveAccessibleName(/\S/);
      await expect(control).toBeInViewport({ ratio: 0.99 });
      expect(await control.evaluate(el => {
        const r = el.getBoundingClientRect();
        const parent = el.closest(".toolbar")!.getBoundingClientRect();
        return r.top >= parent.top && r.bottom <= parent.bottom &&
          el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })).toBe(true);
      await app.keyboard.press("Tab");
    }
  });
}

test("seven channels and one full track fit throughout playback and resizing", async ({ app, mock }) => {
  await openNotes(app, 900, 560);
  const initial = await geometry(app);
  expect(initial.toolbar[3]).toBe(32);
  expect(initial.scroll).toBe(0);
  expect(initial.notes[3]).toBeGreaterThanOrEqual(112);
  expect(initial.visibleTrack).toBeGreaterThanOrEqual(64);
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
  for (const [width, height, expected] of [[900, 640, 56], [1280, 800, 56], [900, 560, 32]]) {
    await app.setViewportSize({ width, height });
    await settled(app);
    await expect.poll(async () => (await geometry(app)).toolbar[3]).toBe(expected);
    expect((await geometry(app)).scroll).toBe(0);
    expect((await geometry(app)).visibleTrack).toBeGreaterThanOrEqual(64);
  }
});
