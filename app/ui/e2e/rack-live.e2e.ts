import type { Page } from "@playwright/test";
import { expect, project, soundsFor, test, type Mock } from "./fixture";

const scene = project(["Kick"], {}, { nextId: 3, arrangement: {
  tracks: [{ id: 2, name: "Audio", color: 1, mute: false }],
  clips: [], audioAssets: [], loopRegion: null,
} });
test.use({ seed: { project: scene, files: soundsFor(["Kick"]), audioLog: [] } });

const knob = (app: Page, field: "volume" | "pan") =>
  app.getByRole("slider", { name: "Kick " + field, exact: true });
const heard = (mock: Mock, field: "volume" | "pan") =>
  mock.eval<number>(`m => m.heardMix(1).${field}`);
const clips = (mock: Mock) => mock.eval<number>("m => m.state.project.arrangement.clips.length");

async function drag(app: Page) {
  const volume = knob(app, "volume");
  await volume.hover();
  const box = (await volume.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await app.mouse.move(x, y);
  await app.mouse.down();
  await app.mouse.move(x, y + 20, { steps: 4 });
  return { x, y };
}

for (const end of ["Escape", "lost capture", "blur"]) {
  test(`a live rack drag restores on ${end}, even after a later pointer release`, async ({ app, mock }) => {
    const volume = knob(app, "volume");
    const id = volume.evaluate(el => new Promise<number>(resolve =>
      el.addEventListener("pointerdown", event => resolve((event as PointerEvent).pointerId), { once: true })));
    const { x, y } = await drag(app);
    try {
      await expect.poll(() => heard(mock, "volume")).toBeCloseTo(0.6);
      expect((await mock.view()).channels[0].volume).toBe(1);
      expect((await mock.view()).dirty).toBe(false);
      if (end === "Escape") await app.keyboard.press("Escape");
      else if (end === "blur") await app.evaluate(() => window.dispatchEvent(new Event("blur")));
      else await volume.evaluate((el, pointer) => el.releasePointerCapture(pointer), await id);
      await app.mouse.move(x, y + 28);
      await expect.poll(() => heard(mock, "volume")).toBe(1);
      await expect(volume).toHaveAttribute("aria-valuenow", "1");
    } finally { await app.mouse.up(); }
    expect(await mock.calls("project_edit")).toHaveLength(0);
    expect((await mock.calls("channel_mix_live")).at(-1)?.args.value).toBeNull();
  });
}

test("a held key previews pan, then release commits once and Undo restores", async ({ app, mock }) => {
  const pan = knob(app, "pan");
  await pan.focus();
  await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  try {
    await app.keyboard.down("ArrowRight");
    await app.keyboard.down("ArrowRight");
    await app.clock.runFor(32);
    await expect.poll(() => heard(mock, "pan")).toBeGreaterThan(0);
    expect(await mock.eval("m => m.view().channels[0].pan")).toBe(0);
  } finally { await app.keyboard.up("ArrowRight"); }
  await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => heard(mock, "pan")).toBe(0);
  await expect(pan).toHaveAttribute("aria-valuenow", "0");
});

test("a Playlist import publishes during a held preview without losing the release", async ({ app, mock }) => {
  const path = "/qa/held.wav";
  await app.keyboard.press("F5");
  const canvas = app.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  const box = (await canvas.boundingBox())!;
  await mock.holdAudio(path, "publication");
  try {
    await mock.dropAudio(path, { x: box.x + 60, y: box.y + 32 });
    await expect.poll(async () => (await mock.calls("audio_import")).length).toBe(1);
    await drag(app);
    await expect.poll(() => heard(mock, "volume")).toBeCloseTo(0.6);
  } finally { await mock.releaseAudio(path); }
  try {
    await expect.poll(() => clips(mock)).toBe(1);
    await expect.poll(async () => (await mock.calls("arrangement_waveform")).length).toBeGreaterThan(0);
    expect(await heard(mock, "volume")).toBeCloseTo(0.6);
    expect((await mock.view()).channels[0].volume).toBe(1);
    await expect(knob(app, "volume")).toHaveAttribute("aria-valuenow", "0.6");
  } finally { await app.mouse.up(); }
  await expect.poll(async () => (await mock.view()).channels[0].volume).toBeCloseTo(0.6);
  expect(await mock.calls("project_edit")).toHaveLength(1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => heard(mock, "volume")).toBe(1);
  expect(await clips(mock)).toBe(1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => clips(mock)).toBe(0);
});

test("the live command restores the stored mix without storing a preview", async ({ app, mock }) => {
  const { generation } = await mock.view();
  const request = (field: string, value: number | null) => app.evaluate(args => {
    const shell = window as unknown as { __TAURI_INTERNALS__: { invoke(name: string, args: object): Promise<unknown> } };
    return shell.__TAURI_INTERNALS__.invoke("channel_mix_live", args);
  }, { generation, channel: 1, field, value });
  await request("pan", 0.6);
  await request("volume", 1.5);
  expect(await heard(mock, "volume")).toBe(1.5);
  expect(await heard(mock, "pan")).toBe(0.6);
  expect((await mock.view()).dirty).toBe(false);
  await app.getByRole("button", { name: "Mute Kick", exact: true }).click();
  await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(true);
  await request("volume", null);
  expect(await mock.eval("m => m.heardMix(1)")).toEqual({ volume: 1, pan: 0.6, mute: true, solo: false });
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(false);
  const afterUndo = await mock.view();
  await request("pan", null);
  expect(await mock.eval("m => m.heardMix(1)")).toEqual({ volume: 1, pan: 0, mute: false, solo: false });
  expect(await mock.view()).toEqual(afterUndo);
});

test("a refused release restores the stored mix after a delayed preview", async ({ app, mock }) => {
  await mock.eval("m => m.holdCommand('channel_mix_live')");
  try {
    await drag(app);
    await expect.poll(async () => (await mock.calls("channel_mix_live")).length).toBe(1);
    await mock.eval("m => m.refuseNext('project_edit', 'Queue full')");
    await app.mouse.up();
    expect(await mock.calls("project_edit")).toHaveLength(0);
  } finally { await mock.eval("m => m.releaseCommand('channel_mix_live')"); }
  await expect.poll(async () => (await mock.calls("channel_mix_live")).at(-1)?.args.value).toBeNull();
  expect(await mock.calls("project_edit")).toHaveLength(1);
  expect(await heard(mock, "volume")).toBe(1);
  await expect(knob(app, "volume")).toHaveAttribute("aria-valuenow", "1");
  expect((await mock.view()).dirty).toBe(false);
});

test.describe("replacement during preview", () => {
  const other = project(["Kick"]);
  other.channels[0].volume = 0.3;
  test.use({ seed: { project: scene, files: { ...soundsFor(["Kick"]),
    "/qa/reused.grooviq": { kind: "project", project: other } }, audioLog: [] } });
  test("a release after Open never targets the new channel with the same ID", async ({ app, mock }) => {
    await drag(app);
    try {
      await expect.poll(() => heard(mock, "volume")).toBeCloseTo(0.6);
      await mock.eval("m => m.queueDialog('/qa/reused.grooviq')");
      await app.keyboard.press("ControlOrMeta+o");
      await expect.poll(async () => (await mock.view()).path).toBe("/qa/reused.grooviq");
      await expect(knob(app, "volume")).toHaveAttribute("aria-valuenow", "0.3");
    } finally { await app.mouse.up(); }
    expect(await heard(mock, "volume")).toBeCloseTo(0.3);
    expect(await mock.calls("project_edit")).toHaveLength(0);
  });
});

test("a click sends nothing, but returning a drag to its start wins over an earlier Undo", async ({ app, mock }) => {
  const volume = knob(app, "volume");
  await volume.click();
  expect(await mock.calls("project_edit")).toHaveLength(0);
  expect(await mock.calls("channel_mix_live")).toHaveLength(0);
  await volume.press("ArrowDown");
  await expect.poll(() => heard(mock, "volume")).toBeCloseTo(0.95);
  await mock.eval("m => m.holdCommand('arrangement_history')");
  try {
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await mock.calls("arrangement_history")).length).toBe(1);
    const { x, y } = await drag(app);
    await expect(volume).toHaveAttribute("aria-valuenow", "0.55");
    await app.mouse.move(x, y);
    await expect(volume).toHaveAttribute("aria-valuenow", "0.95");
  } finally {
    await app.mouse.up();
    await mock.eval("m => m.releaseCommand('arrangement_history')");
  }
  await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(2);
  await expect.poll(() => heard(mock, "volume")).toBeCloseTo(0.95);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => heard(mock, "volume")).toBe(1);
});
