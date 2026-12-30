import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { MockSeed } from "./mockTauri";
import type { SamplerRequest } from "../src/api/sampler";
import { test, expect, project, type Mock } from "./fixture";
import { nextFrame } from "./rollHelpers";

const { editor } = JSON.parse(readFileSync(new URL("../../../tests/fixtures/sampler-replay.json", import.meta.url), "utf8")) as {
  editor: NonNullable<MockSeed["samplerEditor"]>;
};
const { recipes } = editor.gestures;
const seed = (name = "cut") => {
  const song = project(["Loop"], { 1: [1] }, { bpm: 140 });
  song.channels[0].frames = editor.frames;
  song.channels[0].recipe = recipes[name];
  return { project: song, samplerEditor: editor, audioLog: [] };
};
test.use({ seed: seed(), reducedMotion: "reduce" });
async function open(app: Page) {
  await app.getByRole("button", { name: "Edit the Loop sampler" }).press("Enter");
  const dialog = app.getByRole("dialog", { name: "Loop sampler" });
  const wave = dialog.getByRole("group", { name: /slices$/ });
  await expect(wave).toBeVisible();
  return { dialog, wave, first: wave.getByRole("button", { name: /Slice 1,/ }) };
}
const recipe = (mock: Mock) => mock.eval("m => m.state.project.channels[0].recipe");
const edits = async (mock: Mock) => (await mock.calls("sampler_command"))
  .map(c => c.args.request as SamplerRequest).filter(r => r.kind === "plan").map(r => r.action);
async function undo(app: Page, mock: Mock, original = "cut") {
  await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
  await expect.poll(() => recipe(mock)).toEqual(recipes[original]);
  expect(await mock.view()).toMatchObject({ projectCanUndo: false, projectCanRedo: true });
}

test("hold pitch for three steps without changing width or the project, then Undo once", async ({ app, mock }) => {
  const { wave, first, dialog } = await open(app);
  const pitch = dialog.getByRole("slider", { name: "Slice pitch" });
  const box = (await first.boundingBox())!;
  await wave.focus();
  for (let i = 0; i < 3; i++) await app.keyboard.down("ArrowUp");
  await expect(pitch).toHaveAttribute("aria-valuenow", "300");
  const moved = (await first.boundingBox())!;
  expect(moved.y).toBeLessThan(box.y);
  expect(moved.width).toBe(box.width);
  expect(await edits(mock)).toEqual([]);
  await app.keyboard.up("ArrowUp");
  await expect.poll(() => recipe(mock)).toEqual(recipes.pitch);
  expect(await edits(mock)).toHaveLength(1);
  await undo(app, mock);
  await expect(pitch).toHaveAttribute("aria-valuenow", "0");
});

test("press location distinguishes selection, pitch and level, including Escape and a late release", async ({ app, mock }) => {
  const { wave, first, dialog } = await open(app);
  await wave.getByRole("button", { name: /Slice 2,/ }).click();
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  const box = (await first.boundingBox())!;
  const height = (await wave.boundingBox())!.height;
  const start = async () => {
    await app.mouse.move(box.x + 25, box.y + box.height / 2);
    await app.mouse.down();
    await app.mouse.move(box.x + 25, box.y + box.height / 2 - (height - box.height - 12) / 8, { steps: 4 });
  };
  await start();
  await expect(dialog.getByRole("slider", { name: "Slice pitch" })).toHaveAttribute("aria-valuenow", "300");
  await app.keyboard.press("Escape");
  await app.mouse.up();
  expect(await edits(mock)).toEqual([]);
  await start();
  await app.mouse.up();
  await expect.poll(() => recipe(mock)).toEqual(recipes.pitch);
  await undo(app, mock);
  const grip = first.locator("[data-level]");
  const g = (await grip.boundingBox())!;
  await app.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await app.mouse.down();
  await app.mouse.move(g.x + g.width / 2, g.y + g.height / 2 + (box.height - 20) / 2, { steps: 5 });
  await expect(dialog.getByRole("slider", { name: "Slice level" })).toHaveAttribute("aria-valuenow", "0.5");
  await app.mouse.up();
  await expect.poll(() => recipe(mock)).toEqual(recipes.gain);
  await undo(app, mock);
});

test("All moves both blocks with one gesture, then the end fade edits only the chosen slice", async ({ app, mock }) => {
  const { wave, dialog } = await open(app);
  const all = dialog.getByRole("button", { name: "All", exact: true });
  await all.click();
  const top = await wave.getByRole("button", { name: /Slice [12],/ }).evaluateAll(keys => keys.map(k => k.getBoundingClientRect().top));
  await wave.focus();
  await app.keyboard.down("ArrowUp");
  await nextFrame(app);
  const shifted = await wave.getByRole("button", { name: /Slice [12],/ }).evaluateAll(keys => keys.map(k => k.getBoundingClientRect().top));
  expect(shifted.every((y, i) => y < top[i])).toBe(true);
  await app.keyboard.up("ArrowUp");
  await expect.poll(() => recipe(mock)).toEqual(recipes.allPitch);
  await undo(app, mock);
  await all.click();
  const fade = dialog.getByRole("slider", { name: "Slice end fade" });
  await fade.focus();
  for (let i = 0; i < 4; i++) await app.keyboard.down("ArrowRight");
  await app.keyboard.up("ArrowRight");
  await expect.poll(() => recipe(mock)).toEqual(recipes.fade);
  await undo(app, mock);
});

test("Reverse, Mute and their shortcuts expose mixed states and leave plain note keys alone", async ({ app, mock }) => {
  const { wave, dialog } = await open(app);
  await wave.press("r");
  await wave.press("m");
  expect(await edits(mock)).toEqual([]);
  for (const [label, shortcut, saved] of [["Reverse", "Alt+r", "reverse"], ["Mute", "Alt+m", "muted"]]) {
    const button = dialog.getByRole("button", { name: label, exact: true });
    await button.click();
    await expect.poll(() => recipe(mock)).toEqual(recipes[saved]);
    await dialog.getByRole("button", { name: "All", exact: true }).click();
    await expect(button).toHaveAttribute("aria-pressed", "mixed");
    await expect(button).toHaveAccessibleDescription(/Mixed/);
    await dialog.getByRole("button", { name: "All", exact: true }).click();
    await undo(app, mock);
    await wave.press(shortcut);
    await expect.poll(() => recipe(mock)).toEqual(recipes[saved]);
    await undo(app, mock);
  }
});

test.describe("three slices", () => {
  test.use({ seed: seed("split") });
  test("Tighten previews the grid, moves both flags together and restores both in one Undo", async ({ app, mock }) => {
    const { dialog } = await open(app);
    const tighten = dialog.getByRole("button", { name: "Tighten" });
    await tighten.hover();
    await expect(dialog.getByRole("status", { name: "Tighten result" })).toContainText("2");
    expect(await edits(mock)).toEqual([]);
    await tighten.click();
    await expect.poll(() => recipe(mock)).toEqual(recipes.tighten);
    await app.mouse.move(2, 2);
    await expect(dialog.getByRole("status", { name: "Tighten result" })).toHaveCount(0);
    await undo(app, mock, "split");
  });

  test("One confirms the chosen slice, selection stays independent and Undo restores Slices", async ({ app, mock }) => {
    const { dialog, wave, first } = await open(app);
    const mode = dialog.getByRole("radiogroup", { name: "Keys play" });
    await expect(mode.getByRole("radio", { name: "Slices" })).toBeChecked();
    await wave.getByRole("button", { name: /Slice 3,/ }).click();
    const one = mode.getByRole("radio", { name: "One" });
    await one.click();
    const question = app.getByRole("dialog", { name: "Change how keys play?" });
    await expect(question).toContainText("1 note");
    await app.keyboard.press("Escape");
    expect(await recipe(mock)).toEqual(recipes.split);
    await one.click();
    await question.getByRole("button", { name: "Change mode" }).click();
    await expect(one).toBeChecked();
    await first.click();
    await expect(dialog.getByRole("button", { name: /One plays/ })).toHaveAccessibleName(/Slice 3,/);
    expect(await recipe(mock)).toEqual(recipes.one);
    await undo(app, mock, "split");
    await expect(mode.getByRole("radio", { name: "Slices" })).toBeChecked();
    await dialog.getByRole("radio", { name: "Sound" }).click();
    await expect(dialog.getByRole("slider", { name: "Root key" })).toBeDisabled();
    await expect(dialog.getByRole("slider", { name: "Glide" })).toBeDisabled();
    const follow = dialog.getByRole("switch", { name: "Follow keys" });
    await expect(follow).toBeDisabled();
    await follow.click({ force: true });
    await nextFrame(app);
    expect(await mock.view()).toMatchObject({ projectCanUndo: false, projectCanRedo: true });
  });
});

test("narrow editors keep shape, timing and key mode reachable without stealing Escape", async ({ app, mock }) => {
  await app.setViewportSize({ width: 640, height: 400 });
  const { dialog } = await open(app);
  await expect(dialog.getByRole("slider", { name: "Slice pitch" })).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole("radiogroup", { name: "Keys play" })).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("button", { name: "More" }).click();
  await expect(dialog.getByRole("slider", { name: "Slice end fade" })).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole("button", { name: "Tighten" })).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("button", { name: "Reverse" }).click();
  await expect.poll(() => recipe(mock)).toEqual(recipes.reverse);
  await app.keyboard.press("Escape");
  await expect(dialog.getByRole("button", { name: "More" })).toBeFocused();
  await expect(dialog).toBeVisible();
});

test.describe("colliding sixteenths", () => {
  const song = seed("split");
  song.project.channels[0].recipe = { ...recipes.split, slices: recipes.split.slices.map((s, i) =>
    ({ ...s, trigger: [0, 5143, 5500][i] })) };
  test.use({ seed: song });
  test("a conflict stays marked and an unchanged Tighten creates no history entry", async ({ app, mock }) => {
    const { dialog } = await open(app);
    const button = dialog.getByRole("button", { name: "Tighten" });
    await button.focus();
    const skipped = dialog.getByRole("button", { name: /Join slice 2 / });
    await expect(skipped).toHaveAccessibleDescription(/Cannot move/);
    await button.click();
    await dialog.getByRole("slider", { name: "Slice pitch" }).focus();
    await app.mouse.move(2, 2);
    await expect(dialog.getByRole("status", { name: "Tighten result" })).toContainText("1 hit stayed");
    await expect(skipped).toHaveAccessibleDescription(/Cannot move/);
    expect(await edits(mock)).toEqual([]);
    expect(await mock.view()).toMatchObject({ projectCanUndo: false });
  });
});

test.describe("queued shaping", () => {
  // Native Session::plan_sampler_edit results on cut. Only slice 0 changes.
  const replay = structuredClone(editor);
  for (const [from, to, cents, reverse] of [
    ["cut", "tap", 1, false], ["tap", "two", 2, false], ["pitch", "fine", 301, false],
    ["cut", "up", 100, false], ["up", "twice", 200, false], ["twice", "back", 200, true],
  ] as const) {
    const next = structuredClone(recipes.cut);
    const settings = next.slices[0].settings;
    Object.assign(settings, { cents, reverse });
    replay.gestures.recipes[to] = next;
    replay.gestures.steps.push({ from, to, affectedNotes: 0, action: { kind: "settings", values: [settings] } });
  }
  test.use({ seed: { ...seed(), samplerEditor: replay } });
  test("moving the selection during a held arrow keeps the pitch change on the original slice", async ({ app, mock }) => {
    const { wave } = await open(app);
    await wave.focus();
    await app.keyboard.down("ArrowUp");
    await app.keyboard.press("ArrowRight");
    await expect(wave.getByRole("button", { name: /Slice 2,/ })).toHaveAttribute("aria-pressed", "true");
    await app.keyboard.up("ArrowUp");
    await expect.poll(() => recipe(mock)).toEqual(replay.gestures.recipes.up);
  });

  for (const block of [false, true]) test("one tap after " + (block ? "a held block arrow" : "another tap"), async ({ app, mock }) => {
    const { dialog, wave } = await open(app);
    const pitch = dialog.getByRole("slider", { name: "Slice pitch" });
    await mock.eval("m => m.holdCommand('sampler_command')");
    if (block) {
      await wave.focus();
      for (let i = 0; i < 3; i++) await app.keyboard.down("ArrowUp");
      await app.keyboard.up("ArrowUp");
    } else await pitch.press("ArrowRight");
    await expect(pitch).toHaveAttribute("aria-valuenow", block ? "300" : "1");
    await pitch.press("ArrowRight");
    await expect(pitch).toHaveAttribute("aria-valuenow", block ? "301" : "2");
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect.poll(() => recipe(mock)).toEqual(replay.gestures.recipes[block ? "fine" : "two"]);
    expect(await edits(mock)).toHaveLength(2);
  });

  test("two block presses keep their pitch through Reverse and both replies", async ({ app, mock }) => {
    const { dialog, wave } = await open(app);
    const pitch = dialog.getByRole("slider", { name: "Slice pitch" });
    await mock.eval("m => m.holdCommand('sampler_command')");
    await wave.press("ArrowUp");
    await app.keyboard.down("ArrowUp");
    await expect(pitch).toHaveAttribute("aria-valuenow", "200");
    await app.keyboard.up("ArrowUp");
    const reverse = dialog.getByRole("button", { name: "Reverse", exact: true });
    await reverse.click();
    await expect(reverse).toHaveAttribute("aria-pressed", "true");
    await pitch.evaluate(el => {
      const changes: string[] = [];
      new MutationObserver(records => records.forEach(r => changes.push(r.oldValue!)))
        .observe(el, { attributes: true, attributeOldValue: true, attributeFilter: ["aria-valuenow"] });
      Object.assign(el, { changes });
    });
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect.poll(() => recipe(mock)).toEqual(replay.gestures.recipes.back);
    await nextFrame(app);
    await expect(pitch).toHaveAttribute("aria-valuenow", "200");
    expect(await pitch.evaluate(el => (el as HTMLElement & { changes: string[] }).changes)).toEqual([]);
  });

  test("leaving the section drops a held arrow", async ({ app, mock }) => {
    const { wave, dialog } = await open(app);
    await wave.focus();
    await app.keyboard.down("ArrowUp");
    const pitch = dialog.getByRole("slider", { name: "Slice pitch" });
    await expect(pitch).toHaveAttribute("aria-valuenow", "100");
    await dialog.getByRole("button", { name: /Close the/ }).focus();
    await expect(pitch).toHaveAttribute("aria-valuenow", "0");
    await wave.focus();
    await app.keyboard.up("ArrowUp");
    await nextFrame(app);
    expect(await edits(mock)).toEqual([]);
  });

  test("two timing taps before the first answer stay two steps from the accepted flag", async ({ app, mock }) => {
    const { dialog } = await open(app);
    const flag = dialog.getByRole("button", { name: /Join slice 2 / });
    await mock.eval("m => m.holdCommand('sampler_command')");
    await flag.press("Shift+ArrowLeft");
    await expect(flag).toHaveAccessibleName(/0\.249 s/);
    await flag.press("Shift+ArrowLeft");
    await expect(flag).toHaveAccessibleName(/0\.248 s/);
    await dialog.getByRole("button", { name: /Close the/ }).click();
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await nextFrame(app);
    expect(await edits(mock)).toEqual([]);
  });
});

test.describe("removal under an arrow", () => {
  test.use({ seed: seed("split") });
  test("a held arrow cannot move to the next slice when a join arrives", async ({ app, mock }) => {
    const { wave, dialog } = await open(app);
    await mock.eval("m => m.holdCommand('sampler_command')");
    await dialog.getByRole("button", { name: /Join slice 2 / }).press("Delete");
    await wave.press("End");
    await app.keyboard.down("ArrowUp");
    const pitch = dialog.getByRole("slider", { name: "Slice pitch" });
    await expect(pitch).toHaveAttribute("aria-valuenow", "100");
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect.poll(() => recipe(mock)).toEqual(recipes.joinedRight);
    await expect(pitch).toHaveAttribute("aria-valuenow", "0");
    await app.keyboard.down("ArrowDown");
    await expect(pitch).toHaveAttribute("aria-valuenow", "-100");
    await app.keyboard.press("Escape");
    await app.keyboard.up("ArrowDown");
    await app.keyboard.up("ArrowUp");
    await nextFrame(app);
    expect(await edits(mock)).toEqual([{ kind: "recut", starts: [0, 6000] }]);
  });
});
