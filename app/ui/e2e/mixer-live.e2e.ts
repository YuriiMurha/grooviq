import type { Page } from "@playwright/test";
import { expect, project, soundsFor, test, workspaceReady, type Mock } from "./fixture";

const master = { id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false, inserts: [] };
const scene = project(["Kick"], {}, {
  nextId: 3, arrangement: { tracks: [{ id: 2, name: "Audio", color: 1, mute: false }], clips: [], audioAssets: [], loopRegion: null },
  mixer: { mode: "routed", tracks: [master, { ...master, id: 1, name: "Drums", output: 0 }], sends: [], sidechains: [],
    sources: [{ source: { channel: 1 }, destination: 1 }], nextTrackId: 2, nextInsertId: 1, nextSendId: 1 },
});
test.use({ seed: { liveMixer: true, project: scene, files: soundsFor(["Kick"]), audioLog: [] } });
const heard = (mock: Mock) => mock.eval<number>('m => m.heardFader(0, "level")');
const stored = (mock: Mock) => mock.eval<number>("m => m.state.project.mixer.tracks[0].level.db");
const clips = (mock: Mock) => mock.eval<number>("m => m.state.project.arrangement.clips.length");
const level = (app: Page) => app.getByRole("slider", { name: "Master level", exact: true });

async function drag(app: Page) {
  await app.keyboard.press("F9");
  await level(app).hover();
  const box = (await level(app).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await app.mouse.move(x, y);
  await app.mouse.down();
  await app.mouse.move(x, y + 20, { steps: 4 });
  return { x, y };
}

test.describe("direct projects", () => {
  test.use({ seed: { liveMixer: true, files: soundsFor(["Kick"]), audioLog: [], project: {
    ...scene, mixer: { mode: "legacyDirect", tracks: [master], nextTrackId: 1, nextInsertId: 1,
      nextSendId: 1, sends: [], sidechains: [], sources: [] },
  } } });

  for (const first of ["import", "release"]) {
    test("Master stays live across WAV import, first to publish is " + first, async ({ app, mock }) => {
      const path = "/qa/mixer.wav";
      await app.keyboard.press("F5");
      const canvas = app.getByRole("application", { name: "Playlist clips" });
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      const box = (await canvas.boundingBox())!;
      await mock.holdAudio(path, "publication");
      try {
        await mock.dropAudio(path, { x: box.x + 60, y: box.y + 32 });
        await expect.poll(() => mock.calls("audio_import")).toHaveLength(1);
        await drag(app);
        await expect.poll(() => heard(mock)).toBeLessThan(0);
        expect(await stored(mock)).toBe(0);
        if (first === "release") {
          await app.mouse.up();
          await expect.poll(() => stored(mock)).toBeLessThan(0);
        }
      } finally { await mock.releaseAudio(path); }
      await expect.poll(() => clips(mock)).toBe(1);
      if (first === "import") {
        await expect.poll(async () => (await mock.calls("arrangement_waveform")).length).toBeGreaterThan(0);
        expect(await heard(mock)).toBeLessThan(0);
        expect(await stored(mock)).toBe(0);
        await app.mouse.up();
      }
      await expect.poll(() => stored(mock)).toBeLessThan(0);
      expect(await mock.calls("mixer_fader_release")).toHaveLength(1);
      expect(await mock.calls("audio_import")).toHaveLength(1);
      await app.keyboard.press("ControlOrMeta+z");
      if (first === "import") {
        await expect.poll(() => heard(mock)).toBe(0);
        expect(await clips(mock)).toBe(1);
      } else {
        await expect.poll(() => clips(mock)).toBe(0);
        expect(await heard(mock)).toBeLessThan(0);
      }
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => clips(mock)).toBe(0);
      await expect.poll(() => heard(mock)).toBe(0);
      await expect(level(app)).toHaveAttribute("aria-valuenow", "0");
    });
  }
});

test("strip pan restores on Escape, and reload retires the next hold", async ({ app, mock }) => {
  await app.keyboard.press("F9");
  const pan = app.getByRole("slider", { name: "Drums pan", exact: true });
  const heardPan = () => mock.eval<number>('m => m.heardFader(1, "pan")');
  await pan.focus();
  await app.keyboard.down("ArrowRight");
  await expect.poll(heardPan).toBeGreaterThan(0);
  await app.keyboard.press("Escape");
  await app.keyboard.up("ArrowRight");
  await expect.poll(heardPan).toBe(0);
  expect(await mock.calls("mixer_fader_release")).toHaveLength(0);
  await app.keyboard.down("ArrowLeft");
  await expect.poll(heardPan).toBeLessThan(0);
  await app.reload();
  await app.keyboard.up("ArrowLeft");
  await workspaceReady(app);
  await expect.poll(heardPan).toBe(0);
});

test("release waits for the move and keeps the new thumb until the reply", async ({ app, mock }) => {
  await mock.eval('m => m.holdCommand("mixer_fader_live")');
  await mock.eval('m => m.holdCommand("mixer_fader_release")');
  await drag(app);
  await expect.poll(() => mock.calls("mixer_fader_live")).toHaveLength(1);
  await app.mouse.up();
  const end = await level(app).getAttribute("aria-valuenow");
  expect(Number(end)).toBeLessThan(0);
  expect(await mock.calls("mixer_fader_release")).toHaveLength(0);
  await mock.eval('m => m.releaseCommand("mixer_fader_live")');
  await expect.poll(() => mock.calls("mixer_fader_release")).toHaveLength(1);
  await expect(level(app)).toHaveAttribute("aria-valuenow", end!);
  expect(await stored(mock)).toBe(0);
  await mock.eval('m => m.releaseCommand("mixer_fader_release")');
  await expect.poll(() => stored(mock)).toBeCloseTo(Number(end), 1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => heard(mock)).toBe(0);
});

test("a failed release request restores the audible value as well as the thumb", async ({ app, mock }) => {
  await drag(app);
  await expect.poll(() => heard(mock)).toBeLessThan(0);
  await mock.eval('m => m.refuseNext("mixer_fader_release", "Mixer unavailable")');
  await app.mouse.up();
  await expect(app.getByText(/Mixer unavailable/)).toBeVisible();
  await expect(level(app)).toHaveAttribute("aria-valuenow", "0");
  await expect.poll(() => heard(mock)).toBe(0);
  expect(await stored(mock)).toBe(0);
});

for (const end of ["blur", "lost capture"]) {
  test("Master returns to the saved level on " + end, async ({ app, mock }) => {
    await app.evaluate(() => {
      document.addEventListener("pointerdown", event => {
        (event.target as Element).closest(".mx-fader")?.setAttribute("data-pointer", String(event.pointerId));
      }, { once: true });
    });
    const { x, y } = await drag(app);
    try {
      await expect.poll(() => heard(mock)).toBeLessThan(0);
      if (end === "blur") await app.evaluate(() => window.dispatchEvent(new Event("blur")));
      else await level(app).evaluate(el => el.releasePointerCapture(Number(el.getAttribute("data-pointer"))));
      await app.mouse.move(x, y + 28);
      await expect.poll(() => heard(mock)).toBe(0);
      await expect(level(app)).toHaveAttribute("aria-valuenow", "0");
    } finally { await app.mouse.up(); }
    expect(await mock.calls("mixer_fader_release")).toHaveLength(0);
  });
}
