import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { MockSeed } from "./mockTauri";
import type { SamplerRequest } from "../src/api/sampler";
import { expect, project, test, type Mock } from "./fixture";
import { nextFrame } from "./rollHelpers";

const { editor } = JSON.parse(readFileSync(new URL("../../../tests/fixtures/sampler-replay.json", import.meta.url), "utf8")) as {
  editor: NonNullable<MockSeed["samplerEditor"]>;
};
const { filename, bpm } = editor.analysis;
function loop(notes: number[] = []) {
  const song = project(["Loop"], { 1: notes }, { bpm });
  song.channels[0].frames = editor.frames;
  song.channels[0].sample = "/qa/sounds/" + filename;
  return { project: song, samplerEditor: editor, audioLog: [] };
}
test.use({ seed: loop(), reducedMotion: "reduce" });

async function blocks(app: Page) {
  await app.getByRole("button", { name: "Edit the Loop sampler" }).press("Enter");
  const dialog = app.getByRole("dialog", { name: "Loop sampler" });
  await dialog.getByRole("radio", { name: "Blocks" }).click();
  await expect(dialog.getByRole("group", { name: "Slice keys" })).toBeVisible();
  return dialog;
}

const commands = async (mock: Mock) => (await mock.calls("sampler_command")).map(c => c.args.request as SamplerRequest);
const edits = async (mock: Mock) => (await commands(mock)).filter(r => r.kind === "plan").map(r => r.action);
const starts = (mock: Mock) => mock.eval<number[]>("m => m.state.project.channels[0].recipe?.slices.map(s => s.start) ?? []");
const voice = (mock: Mock) => mock.eval<number>("m => m.view().channels[0].sampler.voice_mode");

test("one proposed hit becomes a cut with Mono and one Undo restores the suggestion", async ({ app, mock }) => {
  const dialog = await blocks(app);
  const mark = dialog.getByRole("button", { name: /Cut at 0.250 s/ });
  await expect(mark).toBeVisible();
  const original = await voice(mock);
  expect(original).not.toBe(1);
  expect(await edits(mock)).toEqual([]);
  await mark.click();
  await expect.poll(() => starts(mock)).toEqual([0, 12000]);
  await expect(mark).toHaveCount(0);
  expect(await voice(mock)).toBe(1);
  expect(await edits(mock)).toEqual([editor.cut.action]);
  await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
  await expect(mark).toBeVisible();
  expect(await starts(mock)).toEqual([]);
  expect(await voice(mock)).toBe(original);
  expect((await commands(mock)).filter(r => r.kind === "analyse")).toHaveLength(1);
});

test.describe("notes already play this channel", () => {
  test.use({ seed: loop([0, 4, 8]) });
  test("keep current mode replans the same cut without a voice change", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const original = await voice(mock);
    await dialog.getByRole("button", { name: /Cut at 0.250 s/ }).click();
    await app.getByRole("button", { name: "Keep current mode" }).click();
    await expect.poll(() => starts(mock)).toEqual([0, 12000]);
    expect(await voice(mock)).toBe(original);
    expect(await edits(mock)).toEqual([editor.cut.action, { kind: "recutAs", mode: { kind: "whole" }, starts: [0, 12000] }]);
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect.poll(() => starts(mock)).toEqual([]);
  });

  test("cancel keeps the dashed hit and confirming changes playback without touching the notes", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const mark = dialog.getByRole("button", { name: /Cut at 0.250 s/ });
    const notes = await mock.eval("m => m.state.project.pattern.notes");
    const question = app.getByRole("dialog", { name: "Play slices?" });
    await mark.click();
    await expect(question).toContainText("3 notes");
    expect(await starts(mock)).toEqual([]);
    await app.keyboard.press("Escape");
    await expect(mark).toBeVisible();
    await nextFrame(app);
    expect(await starts(mock)).toEqual([]);
    await mark.click();
    await question.getByRole("button", { name: "Play slices" }).click();
    await expect.poll(() => starts(mock)).toEqual([0, 12000]);
    expect(await voice(mock)).toBe(1);
    expect(await mock.eval("m => m.state.project.pattern.notes")).toEqual(notes);
    expect((await commands(mock)).filter(r => r.kind === "apply").map(r => r.decision)).toEqual(["discard", "confirm"]);
  });
});

test("the knife cuts the visible interval, snaps near a sixteenth and lets Alt bypass it", async ({ app, mock }) => {
  await app.setViewportSize({ width: 890, height: 640 });
  const dialog = await blocks(app);
  const surface = dialog.getByRole("group", { name: /slices$/ });
  await dialog.getByRole("radio", { name: "Cut", exact: true }).click();
  const box = (await surface.boundingBox())!;
  const click = (x: number) => app.mouse.click(box.x + x, box.y + 32);
  await click(174);
  await expect.poll(() => edits(mock)).toEqual([{ kind: "recut", starts: [0, 5143] }]);
  await app.keyboard.down("Alt");
  await click(174);
  await app.keyboard.up("Alt");
  await expect.poll(async () => (await edits(mock))[1]).toEqual({ kind: "recut", starts: [0, 5220] });
  await dialog.getByRole("button", { name: "Zoom in" }).click();
  await click(200);
  await expect.poll(async () => (await edits(mock))[2]).toEqual({ kind: "recut", starts: [0, 9000] });
  await click(400);
  await expect.poll(() => starts(mock)).toEqual([0, 12000]);
  await dialog.getByRole("radio", { name: "Select" }).click();
  await click(600);
  expect(await edits(mock)).toHaveLength(4);
});
