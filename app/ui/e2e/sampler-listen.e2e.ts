import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { MockSeed } from "./mockTauri";
import type { SamplerRequest } from "../src/api/sampler";
import { expect, project, test, type Mock } from "./fixture";
import { nextFrame } from "./rollHelpers";

const { editor } = JSON.parse(readFileSync(new URL("../../../tests/fixtures/sampler-replay.json", import.meta.url), "utf8")) as {
  editor: NonNullable<MockSeed["samplerEditor"]>;
};
function seed() {
  const song = project(["Loop", "Kick"], { 1: [1] }, { bpm: 140 });
  song.channels[0].frames = editor.frames;
  song.channels[0].recipe = structuredClone(editor.gestures.recipes.cut);
  return { project: song, samplerEditor: editor, audioLog: [] };
}
test.use({ seed: seed(), reducedMotion: "reduce" });
async function open(app: Page) {
  await app.getByRole("button", { name: "Edit the Loop sampler" }).press("Enter");
  const dialog = app.getByRole("dialog", { name: "Loop sampler" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const radio = (name: string) => dialog.getByRole("radio", { name, exact: true });
  const play = button("Play preview");
  await expect(play).toBeEnabled();
  return { dialog, button, radio, play, stop: button("Stop preview"), original: radio("Original"), repeat: button("Repeat") };
}
const requests = async (mock: Mock) => (await mock.calls("sampler_command")).map(c => c.args.request as SamplerRequest);
const starts = async (mock: Mock) => (await requests(mock)).filter(r => r.kind === "preview").map(r => [r.sound, r.repeat]);
const stops = async (mock: Mock) => (await requests(mock)).filter(r => r.kind === "stop").map(r => r.token);

test("only Enter starts the focused preview, Space controls the song and Stop releases the token", async ({ app, mock }) => {
  const { play, stop, repeat, original, radio } = await open(app);
  const before = await mock.eval("m => m.state.project");
  await original.click();
  await repeat.click();
  expect(await starts(mock)).toEqual([]);
  await play.press("Enter");
  await expect(stop).toBeFocused();
  await app.keyboard.press("Space");
  await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(true);
  await expect(stop).toBeVisible();
  await repeat.click();
  await radio("Edited").click();
  await expect.poll(() => starts(mock)).toEqual([[{ kind: "original" }, true], [{ kind: "original" }, false], [{ kind: "edited" }, false]]);
  await stop.focus();
  await app.keyboard.press("Space");
  await expect(play).toBeVisible();
  await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(false);
  await expect.poll(async () => new Set(await stops(mock)).size).toBe(3);
  expect(await mock.eval("m => m.state.project")).toEqual(before);
  expect(await mock.view()).toMatchObject({ projectCanUndo: false });
});

test("Escape cancels the gesture and menu before the preview and window", async ({ app, mock }) => {
  const { play, stop, button, dialog } = await open(app);
  await play.click();
  await dialog.getByRole("group", { name: /slices$/ }).focus();
  await app.keyboard.down("ArrowUp");
  await app.keyboard.press("Escape");
  await app.keyboard.up("ArrowUp");
  await expect(stop).toBeVisible();
  await button("Grid").click();
  await app.keyboard.press("Escape");
  await expect(stop).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(play).toBeVisible();
  expect(await stops(mock)).toHaveLength(1);
  expect((await requests(mock)).some(r => r.kind === "plan")).toBe(false);
  await app.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("switching faces keeps the preview, editing switches Original back and closing forgets it", async ({ app, mock }) => {
  const { original, radio, button, play, stop } = await open(app);
  await original.click();
  await play.click();
  await radio("Sound").click();
  await expect(stop).toBeVisible();
  await radio("Blocks").click();
  await expect(original).toBeChecked();
  await button("Reverse").click();
  await expect(radio("Edited")).toBeChecked();
  await expect.poll(() => starts(mock)).toEqual([[{ kind: "original" }, false], [{ kind: "edited" }, false]]);
  await stop.click();
  await original.click();
  await button("Close the Loop sampler").click();
  await expect((await open(app)).radio("Edited")).toBeChecked();
  expect(await starts(mock)).toHaveLength(2);
});

test("a successful start that arrives after closing is immediately released", async ({ app, mock }) => {
  const { play, dialog, button } = await open(app);
  await mock.eval("m => m.holdCommand('sampler_command')");
  await play.click();
  await expect.poll(() => starts(mock)).toHaveLength(1);
  await button("Close the Loop sampler").click();
  await expect(dialog).toHaveCount(0);
  await mock.eval("m => m.releaseCommand('sampler_command')");
  await expect.poll(() => stops(mock)).toHaveLength(1);
  expect((await requests(mock)).some(r => r.kind === "progress")).toBe(false);
});

test("Repeat keeps playing while the keyboard follows another row until song Stop", async ({ app, mock }) => {
  const { play, stop, repeat, original } = await open(app);
  await original.click();
  await repeat.click();
  await play.click();
  await expect.poll(() => starts(mock)).toEqual([[{ kind: "original" }, true]]);
  await app.getByRole("button", { name: /^Kick / }).focus();
  await expect.poll(async () => (await mock.calls("channel_select")).at(-1)?.args.channel).toBe(2);
  await app.keyboard.press("z");
  await expect.poll(async () => (await mock.calls("channel_note")).map(c => [c.args.channel, c.args.on]))
    .toEqual([[2, true], [2, false]]);
  expect(await stops(mock)).toEqual([]);
  await expect(stop).toBeVisible();
  await app.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => stops(mock)).toHaveLength(1);
  await expect(play).toBeVisible();
});

test("a new project ends the active audition", async ({ app, mock }) => {
  const { play } = await open(app);
  await play.click();
  await expect.poll(() => starts(mock)).toHaveLength(1);
  await app.keyboard.press("ControlOrMeta+n");
  await expect.poll(() => stops(mock)).toHaveLength(1);
  await expect.poll(() => mock.calls("project_new")).toHaveLength(1);
});

test("a refused start leaves the sampler ready to try again", async ({ app, mock }) => {
  const { play, dialog, stop, button } = await open(app);
  await mock.eval("m => m.refuseNext('sampler_command', 'Device disconnected.')");
  await play.click();
  await expect(dialog.getByRole("status").filter({ hasText: "Device disconnected." })).toBeVisible();
  await button("Dismiss preview message").click();
  await expect(play).toBeFocused();
  await play.click();
  await expect(stop).toBeVisible();
});

test("holding Enter activates Play and Repeat just once each", async ({ app, mock }) => {
  const { play, repeat } = await open(app);
  for (const control of [play, repeat]) {
    await control.focus();
    for (let i = 0; i < 4; i++) await app.keyboard.down("Enter");
    await app.keyboard.up("Enter");
  }
  await expect.poll(() => starts(mock)).toEqual([[{ kind: "edited" }, false], [{ kind: "edited" }, true]]);
  expect(await stops(mock)).toHaveLength(1);
});

test.describe("Original on an uncut sound", () => {
  const song = seed();
  delete song.project.channels[0].recipe;
  test.use({ seed: song });
  test("a change with the same trim stamp still switches back to Edited", async ({ app, mock }) => {
    const { dialog, play, original } = await open(app);
    await original.click();
    await play.click();
    await dialog.getByRole("switch", { name: "Reverse" }).click();
    await expect.poll(() => starts(mock)).toEqual([[{ kind: "original" }, false], [{ kind: "edited" }, false]]);
    const plays = (await requests(mock)).filter(r => r.kind === "preview");
    expect(plays[1].target.stamp).toBe(plays[0].target.stamp);
  });

  test("waits for the trim view before the only Edited start", async ({ app, mock }) => {
    const { dialog, play, original, stop, button } = await open(app);
    await original.click();
    await play.click();
    const views = async () => (await requests(mock)).filter(r => r.kind === "view").length;
    const passes = async () => new Set((await requests(mock)).filter(r => r.kind === "progress").map(r => r.token)).size;
    await expect.poll(passes).toBe(1);
    const initial = await views();
    await mock.eval("m => m.holdCommand('sampler_command')");
    await dialog.getByRole("slider", { name: /region start/i }).press("ArrowRight");
    await expect.poll(views).toBeGreaterThan(initial);
    expect(await stops(mock)).toHaveLength(0);
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect.poll(passes).toBe(2);
    const plays = (await requests(mock)).filter(r => r.kind === "preview");
    expect(plays.map(r => r.sound.kind)).toEqual(["original", "edited"]);
    expect(plays[1].target.stamp).not.toBe(plays[0].target.stamp);
    await expect(button("Dismiss preview message")).toHaveCount(0);
    await expect(stop).toBeVisible();
  });
});

for (const one of [false, true]) test.describe(one ? "muted assigned slice" : "all slices muted", () => {
  const song = seed();
  const recipe = song.project.channels[0].recipe!;
  if (one) recipe.mode = { kind: "one", slice: recipe.slices[1].settings.slice };
  recipe.slices.forEach((s, i) => { s.settings.muted = !one || i === 1; });
  const replay = structuredClone(editor);
  const unmuted = structuredClone(recipe);
  const settings = unmuted.slices[Number(one)].settings;
  settings.muted = false;
  Object.assign(replay.gestures.recipes, { quiet: recipe, unmuted });
  replay.gestures.steps.push({ from: "quiet", to: "unmuted", affectedNotes: 0, action: { kind: "settings", values: [settings] } });
  test.use({ seed: { ...song, samplerEditor: replay } });
  test("explains the silence and still allows Original", async ({ app, mock }) => {
    const { dialog, play, stop, original, button } = await open(app);
    await play.click();
    await expect(dialog.getByRole("status").filter({ hasText: /assigned slice|no audible/i })).toBeVisible();
    expect(await starts(mock)).toEqual([]);
    await button("Mute").click();
    await expect(button("Dismiss preview message")).toHaveCount(0);
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect.poll(() => mock.eval("m => m.state.project.channels[0].recipe")).toEqual(recipe);
    await original.click();
    await play.click();
    await expect(stop).toBeVisible();
    await nextFrame(app);
    expect(await starts(mock)).toEqual([[{ kind: "original" }, false]]);
  });
});

type Host = Window & {
  __TAURI_INTERNALS__: { invoke: (cmd: string, args?: { request?: SamplerRequest }) => Promise<unknown> };
  position: number | null;
};

test("the Sounds panel and sampler take the preview from one another", async ({ app, mock }) => {
  await app.evaluate(() => {
    const shell = (window as unknown as Host).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    let end: () => void;
    shell.invoke = async (cmd, args) => {
      if (cmd === "library_folders") return { ticket: "0", restoring: false, notice: null, folders: [
        { id: 1, revision: "1", status: "ready", sounds: 1, name: "Kit", limits: [], unreadable: 0 },
      ] };
      if (cmd === "library_search") return { revision: "1", next: null, hits: [{ id: "1".repeat(32), name: "Bell", folder: "" }] };
      if (cmd === "library_contains") return true;
      if (cmd === "library_describe") return { kind: "audio", seconds: 1, peaks: [1] };
      if (cmd === "library_preview") return new Promise<void>(resolve => { end = resolve; });
      if (cmd === "library_stop") return end();
      return invoke(cmd, args);
    };
  });
  await app.getByRole("button", { name: "Add folder" }).click();
  const file = app.getByRole("option", { name: /Bell/ });
  await expect(file).toBeVisible();
  const { play, stop } = await open(app);
  await play.click();
  await file.click();
  await expect.poll(() => stops(mock)).toHaveLength(1);
  await expect(file).toHaveAccessibleName(/Playing/);
  await play.click();
  await expect(file).not.toHaveAccessibleName(/Playing/);
  await expect(stop).toBeVisible();
});

test.describe("a gap before the moved flag", () => {
  const song = seed();
  song.project.channels[0].recipe = editor.gestures.recipes.right;
  test.use({ seed: song });
  test.beforeEach(async ({ app }) => {
    await app.evaluate(() => {
      const host = window as unknown as Host;
      const shell = host.__TAURI_INTERNALS__;
      const invoke = shell.invoke;
      host.position = 0.875;
      shell.invoke = async (cmd, args) => {
        const reply = await invoke(cmd, args);
        if (cmd === "sampler_command" && args?.request?.kind === "progress") {
          (reply as { result: { position: number | null } }).result.position = host.position;
        }
        return reply;
      };
    });
  });
  async function moving(app: Page) {
    const controls = await open(app);
    const { dialog, play } = controls;
    const line = dialog.locator(".preview-line");
    const fraction = () => line.evaluate(el => {
      const box = el.parentElement!.getBoundingClientRect();
      return (el.getBoundingClientRect().x - box.x) / box.width;
    });
    await play.click();
    await expect.poll(fraction).toBeCloseTo(0.875, 2);
    return { ...controls, line, fraction };
  }

  test("the line follows live Reverse during a single pass", async ({ app }) => {
    const { dialog, radio, fraction } = await moving(app);
    await radio("Sound").click();
    await expect.poll(fraction).toBeCloseTo(0.625, 2);
    await dialog.getByRole("switch", { name: "Reverse" }).click();
    await expect.poll(fraction).toBeCloseTo(0.875, 2);
  });

  test("the line disappears in silence, follows the original file and clears at the natural end", async ({ app, mock }) => {
    const { play, original, radio, line, fraction } = await moving(app);
    await app.evaluate(() => { (window as unknown as Host).position = 0.625; });
    await expect(line).toHaveCount(0);
    await original.click();
    await expect.poll(fraction).toBeCloseTo(0.875, 2);
    await radio("Sound").click();
    await expect.poll(fraction).toBeCloseTo(0.625, 2);
    await app.evaluate(() => { (window as unknown as Host).position = null; });
    await expect(play).toBeVisible();
    await expect(line).toHaveCount(0);
    expect(await stops(mock)).toHaveLength(1);
  });
});

test.describe("Original keys", () => {
  const song = seed();
  song.project.channels[0].recipe = editor.gestures.recipes.one;
  test.use({ seed: song });

  test("armed and stopped still auditions Original, including a key held across Play", async ({ app, mock }) => {
    const { original, stop, play } = await open(app);
    await original.click();
    await app.getByRole("button", { name: "Record", exact: true }).click();
    await app.keyboard.down("q");
    await expect.poll(() => starts(mock)).toEqual([[{ kind: "originalKey", key: 60 }, false]]);
    await app.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(true);
    await expect(stop).toBeVisible();
    await app.keyboard.up("q");
    await expect(play).toBeVisible();
    expect(await stops(mock)).toHaveLength(1);
    expect(await mock.calls("channel_note")).toEqual([]);
  });

  test("Record routes typing keys into the edited channel while Original is selected", async ({ app, mock }) => {
    const { original } = await open(app);
    await original.click();
    await app.getByRole("button", { name: "Record", exact: true }).click();
    await app.getByRole("button", { name: "Play", exact: true }).click();
    await mock.eval("m => m.hold(480)");
    await app.keyboard.down("q");
    await expect.poll(() => mock.calls("channel_note")).toHaveLength(1);
    await mock.eval("m => m.hold(720)");
    await app.keyboard.up("q");
    await expect.poll(() => mock.eval("m => m.notes().find(n => n.channel === 1 && n.tick === 480)"))
      .toMatchObject({ key: 60, length: 240 });
    expect(await starts(mock)).toEqual([]);
    await expect(original).toBeChecked();
  });

  test("a key supersedes the last token without changing the One assignment or entering notes", async ({ app, mock }) => {
    const { original, repeat, play, stop } = await open(app);
    await original.click();
    await repeat.click();
    const before = await mock.eval("m => m.state.project");
    await app.keyboard.down("q");
    await expect.poll(() => starts(mock)).toEqual([[{ kind: "originalKey", key: 60 }, false]]);
    await app.keyboard.down("z");
    await expect.poll(() => starts(mock)).toEqual([
      [{ kind: "originalKey", key: 60 }, false], [{ kind: "originalKey", key: 48 }, false],
    ]);
    await app.keyboard.up("q");
    await nextFrame(app);
    await expect(stop).toBeVisible();
    expect(await stops(mock)).toHaveLength(1);
    await app.keyboard.up("z");
    await expect(play).toBeVisible();
    await expect.poll(async () => new Set(await stops(mock)).size).toBe(2);
    expect(await mock.calls("channel_note")).toEqual([]);
    expect(await mock.eval("m => m.state.project")).toEqual(before);
    expect(await mock.view()).toMatchObject({ projectCanUndo: false });
  });

  test("each key keeps its release when switching the audition source", async ({ app, mock }) => {
    const { original, radio, play, stop } = await open(app);
    await app.keyboard.down("q");
    await original.click();
    await app.keyboard.up("q");
    await expect.poll(async () => (await mock.calls("channel_note")).map(c => [c.args.key, c.args.on]))
      .toEqual([[60, true], [60, false]]);
    await app.keyboard.down("w");
    await expect(stop).toBeVisible();
    await radio("Edited").click();
    await expect(play).toBeVisible();
    await play.click();
    await app.keyboard.up("w");
    await expect.poll(() => starts(mock)).toEqual([[{ kind: "originalKey", key: 62 }, false], [{ kind: "edited" }, false]]);
    await nextFrame(app);
    expect(await stops(mock)).toHaveLength(1);
    expect(await mock.calls("channel_note")).toHaveLength(2);
    await expect(stop).toBeVisible();
  });

  test("a late start is released on blur and closing restores channel notes", async ({ app, mock }) => {
    const { original, button } = await open(app);
    await original.click();
    await mock.eval("m => m.holdCommand('sampler_command')");
    await app.keyboard.down("q");
    await expect.poll(() => starts(mock)).toHaveLength(1);
    await app.evaluate(() => window.dispatchEvent(new Event("blur")));
    await app.keyboard.up("q");
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect.poll(() => stops(mock)).toHaveLength(1);
    expect(await mock.calls("channel_note")).toEqual([]);
    await button("Close the Loop sampler").click();
    await app.keyboard.press("z");
    await expect.poll(async () => (await mock.calls("channel_note")).map(c => [c.args.key, c.args.on]))
      .toEqual([[48, true], [48, false]]);
  });
});

test.describe("muted channel", () => {
  const song = seed();
  song.project.channels[0].mute = true;
  test.use({ seed: song });

  test("a muted Original key never falls through to a recorded note", async ({ app, mock }) => {
    const { original, dialog } = await open(app);
    await original.click();
    await app.keyboard.press("q");
    await expect(dialog.getByRole("status").filter({ hasText: /channel is muted/i })).toBeVisible();
    expect(await starts(mock)).toEqual([]);
    expect(await mock.calls("channel_note")).toEqual([]);
    await app.getByRole("button", { name: "Mute Loop", exact: true }).press("Enter");
    await expect(dialog.getByRole("button", { name: "Dismiss preview message" })).toHaveCount(0);
  });
});
