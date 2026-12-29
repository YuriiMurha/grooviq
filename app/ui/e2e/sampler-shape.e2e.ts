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
