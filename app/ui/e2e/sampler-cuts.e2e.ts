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
  await expect(dialog.getByRole("group", { name: /slices$/ })).toBeFocused();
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

test("grid divisions send the absolute source frames", async ({ app, mock }) => {
  const dialog = await blocks(app);
  for (const [i, division] of [4, 8, 16].entries()) {
    await dialog.getByRole("button", { name: "Grid" }).click();
    await dialog.getByRole("menuitem", { name: "1/" + division + " · " + [2, 3, 5][i] + " slices", exact: true }).click();
    await expect.poll(async () => (await edits(mock))[i]).toEqual({
      kind: "recut", starts: [[0, 20571], [0, 10286, 20571], [0, 5143, 10286, 15429, 20571]][i],
    });
  }
});

test.describe("the last cut", () => {
  const seed = loop([1]);
  seed.project.channels[0].recipe = editor.cut.recipe;
  test.use({ seed });
  test("Whole warns about the note, Cancel preserves the map and Undo brings it back", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const whole = dialog.getByRole("button", { name: "Whole", exact: true });
    await whole.click();
    const question = app.getByRole("dialog", { name: "Play the whole sound?" });
    await expect(question).toContainText("1 note");
    await question.getByRole("button", { name: "Cancel" }).click();
    expect(await starts(mock)).toEqual([0, 12000]);
    await whole.click();
    await question.getByRole("button", { name: "Play whole" }).click();
    await expect.poll(() => starts(mock)).toEqual([0]);
    await expect(dialog.getByRole("group", { name: /slices$/ })).toBeFocused();
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect.poll(() => starts(mock)).toEqual([0, 12000]);
  });
});

test.describe("a full map", () => {
  const seed = loop();
  const frames = 28_800_000;
  seed.project.channels[0].frames = frames;
  seed.project.channels[0].recipe = { ...editor.cut.recipe, end: frames,
    slices: Array.from({ length: 64 }, (_, i) => ({ start: frames * i / 64, trigger: frames * i / 64, key: 60 + i,
      settings: { ...editor.cut.recipe.slices[0].settings, slice: String(i) } })) };
  test.use({ seed });
  test("a 65th slice and an oversized grid are refused intact before Plan", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const flags = await dialog.getByRole("group", { name: "Timing flags" }).getByRole("button")
      .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
    expect(flags).toHaveLength(63);
    expect(flags.every((box, i) => box.width <= 18 && (!i || box.x >= flags[i - 1].right))).toBe(true);
    const before = await starts(mock);
    const messages = app.getByRole("status", { name: "Messages" });
    await dialog.getByRole("radio", { name: "Cut", exact: true }).click();
    await dialog.getByRole("group", { name: /slices$/ }).click({ position: { x: 82, y: 62 } });
    await expect(messages).toContainText("64");
    await messages.getByRole("button", { name: "Dismiss" }).click();
    await dialog.getByRole("button", { name: "Grid" }).click();
    const option = dialog.getByRole("menuitem", { name: /^1\/4 · / });
    await expect(option).toBeDisabled();
    await app.keyboard.press("Escape");
    expect(await edits(mock)).toEqual([]);
    expect(await starts(mock)).toEqual(before);
    expect((await mock.view()).dirty).toBe(false);
  });
});

test("hit amount previews locally, Escape cancels and release submits the strongest hits once", async ({ app, mock }) => {
  const dialog = await blocks(app);
  const slider = dialog.getByRole("slider", { name: "Hit amount" });
  await expect(slider).toHaveValue("7");
  const box = (await slider.boundingBox())!;
  const drag = async () => {
    await app.mouse.move(box.x + box.width - 6, box.y + box.height / 2);
    await app.mouse.down();
    await app.mouse.move(box.x + 5, box.y + box.height / 2, { steps: 10 });
    await expect(slider).toHaveValue("1");
    await expect(dialog.getByRole("button", { name: /Cut at / })).toHaveCount(1);
    expect(await edits(mock)).toEqual([]);
  };
  await drag();
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(slider).toHaveValue("7");
  expect(await edits(mock)).toEqual([]);
  await drag();
  await mock.eval("m => m.holdCommand('sampler_command')");
  await app.mouse.up();
  await nextFrame(app);
  expect(await slider.inputValue()).toBe("1");
  expect(await starts(mock)).toEqual([]);
  await mock.eval("m => m.releaseCommand('sampler_command')");
  await expect.poll(() => edits(mock)).toEqual([{ kind: "recut", starts: [0, 1800] }]);
  await expect.poll(() => starts(mock)).toEqual([0, 1800]);
  await expect(slider).toHaveValue("1");
  await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
  await expect(slider).toHaveValue("7");
  expect(await starts(mock)).toEqual([]);
});

test("Hits submits one complete map in time order", async ({ app, mock }) => {
  const dialog = await blocks(app);
  await dialog.getByRole("button", { name: /^Hits/ }).click();
  await expect.poll(() => edits(mock)).toEqual([{ kind: "recut", starts: [0, 1800, 6000, 7800, 12000, 13800, 18000, 19800] }]);
});

test("each suggested hit and a click on its flag have separate Undo steps", async ({ app, mock }) => {
  const dialog = await blocks(app);
  await dialog.getByRole("button", { name: /Cut at 0.250 s/ }).click();
  await expect.poll(() => starts(mock)).toEqual([0, 12000]);
  await dialog.getByRole("button", { name: /Cut at 0.125 s/ }).click();
  await expect.poll(() => starts(mock)).toEqual([0, 6000, 12000]);
  const flag = dialog.getByRole("button", { name: /Join slice 3 .*drag/i });
  const box = (await flag.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await app.mouse.move(x - 30, y);
  await app.mouse.down();
  await app.mouse.move(x, y);
  await app.mouse.up();
  await app.mouse.down();
  await app.mouse.move(x + 24, y);
  await app.mouse.move(x, y);
  await app.mouse.up();
  await nextFrame(app);
  expect(await edits(mock)).toHaveLength(2);
  await flag.click();
  await expect.poll(() => starts(mock)).toEqual([0, 12000]);
  await expect(dialog.getByRole("group", { name: /slices$/ })).toBeFocused();
  for (const before of [[0, 6000, 12000], [0, 12000], []]) {
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect.poll(() => starts(mock)).toEqual(before);
  }
  expect((await commands(mock)).filter(r => r.kind === "analyse")).toHaveLength(1);
});

test.describe("timing flag", () => {
  const seed = loop();
  seed.project.channels[0].recipe = editor.cut.recipe;
  test.use({ seed, viewport: { width: 890, height: 640 } });
  const trigger = (mock: Mock) => mock.eval<number>("m => m.state.project.channels[0].recipe.slices[1].trigger");
  const second = (app: Page) => app.getByRole("button", { name: /Join slice 2 .*drag/i });
  async function drag(app: Page, dx = -54) {
    const box = (await second(app).boundingBox())!;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await app.mouse.move(x, y);
    await app.mouse.down();
    await app.mouse.move(x + dx, y, { steps: 4 });
  }

  test("the amount preview dims a superseded flag and Escape restores it", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const slider = dialog.getByRole("slider", { name: "Hit amount" });
    await slider.focus();
    await app.keyboard.down("Home");
    await expect.poll(() => second(app).evaluate(el => Number(getComputedStyle(el).opacity))).toBeLessThan(1);
    await app.keyboard.press("Escape");
    await app.keyboard.up("Home");
    await expect(second(app)).toHaveCSS("opacity", "1");
    expect(await edits(mock)).toEqual([]);
  });

  test("the flag and block follow the snapped time before release and only timing changes", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const first = dialog.getByRole("group", { name: /slices$/ }).getByRole("button", { name: /Slice 1,/ });
    const width = async () => (await first.boundingBox())!.width;
    const original = await width();
    const x = (await second(app).boundingBox())!.x;
    await drag(app);
    await expect.poll(width).toBeCloseTo(original * 10286 / 12000, 0);
    expect((await second(app).boundingBox())!.x - x).toBeCloseTo(original * (10286 / 12000 - 1), 0);
    expect(await edits(mock)).toEqual([]);
    await mock.eval("m => m.holdCommand('sampler_command')");
    await app.mouse.up();
    await nextFrame(app);
    expect(await width()).toBeCloseTo(original * 10286 / 12000, 0);
    expect(await trigger(mock)).toBe(12000);
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect.poll(() => trigger(mock)).toBe(10286);
    expect(await edits(mock)).toEqual([{ kind: "triggers", frames: [0, 10286] }]);
    expect(await starts(mock)).toEqual([0, 12000]);
    await drag(app, -172);
    await app.mouse.up();
    await expect.poll(() => trigger(mock)).toBe(5143);
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect.poll(() => trigger(mock)).toBe(10286);
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect.poll(width).toBeCloseTo(original, 0);
    expect(await trigger(mock)).toBe(12000);
  });

  test("a cut arriving during a flag drag preserves the flag id and new neighbours", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const mark = dialog.getByRole("button", { name: /Cut at 0.125 s/ });
    await expect(mark).toBeVisible();
    await mock.eval("m => m.holdCommand('sampler_command')");
    await mark.click();
    await drag(app);
    const target = (await second(app).boundingBox())!.x;
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect(dialog.getByRole("button", { name: /Join slice 3 / })).toBeVisible();
    expect((await second(app).boundingBox())!.x).toBeCloseTo(target, 0);
    await app.mouse.up();
    await expect.poll(async () => (await edits(mock))[1]).toEqual({ kind: "triggers", frames: [0, 6000, 10286] });
  });

  test("Alt releases at the unsnapped frame and arrow keys use a sixteenth or one ms", async ({ app, mock }) => {
    await blocks(app);
    await app.keyboard.down("Alt");
    await drag(app);
    await app.mouse.up();
    await app.keyboard.up("Alt");
    await expect.poll(async () => (await edits(mock))[0]).toEqual({ kind: "triggers", frames: [0, 10380] });
    await second(app).press("ArrowLeft");
    await expect.poll(async () => (await edits(mock))[1]).toEqual({ kind: "triggers", frames: [0, 6857] });
    await second(app).press("Shift+ArrowRight");
    await expect.poll(async () => (await edits(mock))[2]).toEqual({ kind: "triggers", frames: [0, 12048] });
    await second(app).press("Delete");
    await expect.poll(() => starts(mock)).toEqual([0]);
  });

  test("Escape, lost capture, blur and resize each retire a held flag before a late release", async ({ app, mock }) => {
    await blocks(app);
    for (const cancel of [
      () => app.keyboard.press("Escape"),
      () => second(app).evaluate(el => el.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 }))),
      () => app.evaluate(() => window.dispatchEvent(new Event("blur"))),
      () => app.setViewportSize({ width: 760, height: 580 }),
    ]) {
      await drag(app);
      await cancel();
      await nextFrame(app);
      await app.mouse.up();
      await expect(second(app)).toBeVisible();
      expect(await edits(mock)).toEqual([]);
    }
  });
});

test.describe("One assignment", () => {
  const seed = loop([1]);
  seed.project.channels[0].recipe = editor.gestures.recipes.one;
  test.use({ seed });
  test("a removed One assignment requires a survivor, cancellation or one compound edit", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const keys = dialog.getByRole("group", { name: "Slice keys" });
    const assigned = keys.getByRole("button", { name: /One plays/ });
    await keys.getByRole("button", { name: /Slice 2,/ }).click();
    await expect(assigned).toHaveAccessibleName(/Slice 3,/);
    const flag = dialog.getByRole("button", { name: /Join slice 3 / });
    await flag.click();
    const choose = app.getByRole("dialog", { name: "Which slice should One play?" });
    const options = choose.getByRole("combobox");
    await expect(options.getByRole("option")).toHaveCount(2);
    await app.keyboard.press("Escape");
    expect(await edits(mock)).toEqual([]);
    await expect(assigned).toHaveAccessibleName(/Slice 3,/);
    await flag.press("Delete");
    await options.selectOption("0");
    await choose.getByRole("button", { name: "Use slice" }).click();
    const confirm = app.getByRole("dialog", { name: "Change slices?" });
    await expect(confirm).toContainText("1 note");
    expect(await starts(mock)).toEqual([0, 6000, 12000]);
    await confirm.getByRole("button", { name: "Apply cuts" }).click();
    await expect(assigned).toHaveAccessibleName(/Slice 1,/);
    expect(await edits(mock)).toEqual([{ kind: "recutAs", starts: [0, 12000], mode: { kind: "one", slice: "0" } }]);
    expect(await starts(mock)).toEqual([0, 12000]);
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect(assigned).toHaveAccessibleName(/Slice 3,/);
    expect(await starts(mock)).toEqual([0, 6000, 12000]);
  });
});

test("two hit presses while the first call waits apply both cuts in order", async ({ app, mock }) => {
  const dialog = await blocks(app);
  const mark = (time: string) => dialog.getByRole("button", { name: "Cut at " + time + " s" });
  await expect(mark("0.250")).toBeVisible();
  await mock.eval("m => m.holdCommand('sampler_command')");
  await mark("0.250").click();
  await mark("0.125").click();
  await mock.eval("m => m.releaseCommand('sampler_command')");
  await expect.poll(() => starts(mock)).toEqual([0, 6000, 12000]);
  expect(await edits(mock)).toEqual([editor.cut.action, { kind: "recut", starts: [0, 6000, 12000] }]);
  await expect(app.getByRole("status", { name: "Messages" }).getByRole("button")).toHaveCount(0);
  await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
  await expect.poll(() => starts(mock)).toEqual([0, 12000]);
});

test.describe("a preceding Undo", () => {
  const seed = loop();
  seed.project.channels[0].recipe = editor.cut.recipe;
  test.use({ seed });

  test("cutting while Undo is in flight adds to the map Undo restores", async ({ app, mock }) => {
    const dialog = await blocks(app);
    await dialog.getByRole("button", { name: "Whole", exact: true }).click();
    await expect.poll(() => starts(mock)).toEqual([0]);
    await mock.eval("m => m.holdCommand('step_history_head')");
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect.poll(() => mock.calls("step_history_head")).toHaveLength(1);
    await dialog.getByRole("button", { name: /Cut at 0.125 s/ }).click();
    await mock.eval("m => m.releaseCommand('step_history_head')");
    await expect.poll(() => starts(mock)).toEqual([0, 6000, 12000]);
    expect(await edits(mock)).toEqual([{ kind: "recut", starts: [0] }, { kind: "recut", starts: [0, 6000, 12000] }]);
  });
});

test("closing the window cancels a held scan and the next window gets its own marks", async ({ app, mock }) => {
  await mock.eval("m => m.holdSampler('1')");
  const dialog = await blocks(app);
  await expect.poll(async () => (await commands(mock)).filter(r => r.kind === "analyse")).toHaveLength(1);
  await dialog.getByRole("button", { name: /Close the/ }).click();
  await expect.poll(async () => (await commands(mock)).filter(r => r.kind === "cancelAnalysis").map(r => r.ticket)).toEqual(["1"]);
  await blocks(app);
  await mock.eval("m => m.releaseSampler('1')");
  await expect(dialog.getByRole("button", { name: /Cut at / })).toHaveCount(7);
  expect((await commands(mock)).filter(r => r.kind === "analyse")).toHaveLength(2);
  expect(await edits(mock)).toEqual([]);
});

test("an edit waiting for its turn cannot affect a reopened window", async ({ app, mock }) => {
  const dialog = await blocks(app);
  const mark = dialog.getByRole("button", { name: /Cut at 0.250 s/ });
  await expect(mark).toBeVisible();
  await mock.eval("m => m.holdCommand('sampler_command')");
  await mark.click();
  await dialog.getByRole("button", { name: /Close the/ }).click();
  await mock.eval("m => m.releaseCommand('sampler_command')");
  await blocks(app);
  await expect(mark).toBeVisible();
  expect(await edits(mock)).toEqual([]);
  expect(await starts(mock)).toEqual([]);
});

for (const moved of ["moved", "right"]) test.describe("a flag moved " + (moved === "right" ? "right" : "left"), () => {
  const seed = loop();
  seed.project.channels[0].recipe = editor.gestures.recipes[moved];
  test.use({ seed, viewport: { width: 890, height: 640 } });

  test("cuts use ruler time and only audible hits are offered", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const surface = dialog.getByRole("group", { name: /slices$/ });
    const wave = (await surface.boundingBox())!;
    const time = moved === "right" ? 19800 : 12086;
    const mark = dialog.getByRole("button", { name: "Cut at " + (time / 48000).toFixed(3) + " s" });
    const center = async () => {
      const box = (await mark.boundingBox())!;
      return box.x + box.width / 2 - wave.x;
    };
    await expect(mark).toBeVisible();
    if (moved === "right") {
      await expect(dialog.getByRole("slider", { name: "Hit amount" })).toHaveValue("5");
      await expect(dialog.getByRole("button", { name: "Cut at 0.375 s" })).toHaveCount(0);
      expect(await center()).toBeCloseTo(19800 / 30, 0);
      await mark.click();
      await expect.poll(() => starts(mock)).toEqual([0, 12000, 13800]);
      await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
      await expect(mark).toBeVisible();
      await dialog.getByRole("button", { name: /^Hits/ }).click();
      await expect.poll(() => starts(mock)).toEqual([0, 1800, 6000, 7800, 12000, 13800]);
    } else {
      expect(await center()).toBeCloseTo((10286 + 1800) / 30, 0);
      await dialog.getByRole("radio", { name: "Cut", exact: true }).click();
      await app.mouse.click(wave.x + 516, wave.y + 42);
      await expect.poll(() => starts(mock)).toEqual([0, 12000, 17143]);
      const added = dialog.getByRole("button", { name: /Join slice 3 / });
      const first = (await surface.getByRole("button", { name: /Slice 3,/ }).boundingBox())!;
      await expect(added).toBeVisible();
      expect(first.x - wave.x).toBeCloseTo(15429 / 30, 0);
    }
  });
});

test.describe("a held arrow", () => {
  const seed = loop();
  seed.project.bpm = 240;
  seed.project.channels[0].recipe = editor.cut.recipe;
  test.use({ seed });

  test("a held arrow previews two sixteenths, sends one edit and needs one Undo", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const flag = dialog.getByRole("button", { name: /Join slice 2 / });
    await flag.focus();
    await app.keyboard.down("ArrowRight");
    await app.keyboard.down("ArrowRight");
    await expect(flag).toHaveAccessibleName(/0.375 s/);
    expect(await edits(mock)).toEqual([]);
    await app.keyboard.up("ArrowRight");
    await expect.poll(() => edits(mock)).toEqual([{ kind: "triggers", frames: [0, 18000] }]);
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect(flag).toHaveAccessibleName(/0.250 s/);
    expect(await mock.view()).toMatchObject({ projectCanUndo: false, projectCanRedo: true });
  });
});

test.describe("the last two flags", () => {
  const seed = loop();
  seed.project.channels[0].recipe = editor.gestures.recipes.split;
  test.use({ seed });

  test("holding Enter joins once and puts focus on the surviving left flag", async ({ app, mock }) => {
    const dialog = await blocks(app);
    await dialog.getByRole("button", { name: /Join slice 2 / }).focus();
    await app.keyboard.down("Enter");
    await expect.poll(() => starts(mock)).toEqual([0, 6000]);
    await expect(dialog.getByRole("button", { name: /Join slice 3 / })).toBeFocused();
    await app.keyboard.down("Enter");
    await app.keyboard.up("Enter");
    await nextFrame(app);
    expect(await edits(mock)).toEqual([{ kind: "recut", starts: [0, 6000] }]);
    await app.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });
});

test.describe("keyboard timing across the edge of a zoomed view", () => {
  const song = loop();
  song.project.bpm = 240;
  song.project.channels[0].recipe = editor.gestures.recipes.split;
  test.use({ seed: song });

  test("the view follows the moved flag and Delete never joins its neighbour", async ({ app, mock }) => {
    const dialog = await blocks(app);
    await dialog.getByRole("button", { name: "Zoom in" }).click();
    const flag = dialog.getByRole("button", { name: /Join slice 2 / });
    await flag.focus();
    await app.keyboard.down("ArrowRight");
    await app.keyboard.down("ArrowRight");
    await expect(flag).toBeInViewport({ ratio: 1 });
    await expect.poll(async () => Number(await dialog.getByRole("slider", { name: "Scroll waveform" }).inputValue())).toBeGreaterThan(6000);
    await app.keyboard.up("ArrowRight");
    await expect(flag).toBeFocused();
    await app.keyboard.press("Delete");
    await expect.poll(() => edits(mock)).toEqual([
      { kind: "triggers", frames: [0, 6000, 18000] }, { kind: "recut", starts: [0, 6000] },
    ]);
  });

  test("panning a focused flag away puts focus on the wave and Delete does nothing", async ({ app, mock }) => {
    const dialog = await blocks(app);
    await dialog.getByRole("button", { name: "Zoom in" }).click();
    const wave = dialog.getByRole("group", { name: /slices$/ });
    await dialog.getByRole("button", { name: /Join slice 2 / }).focus();
    await wave.dispatchEvent("wheel", { shiftKey: true, deltaY: -5000 });
    await expect(wave).toBeFocused();
    await app.keyboard.press("Delete");
    await nextFrame(app);
    expect(await edits(mock)).toEqual([]);
  });

  test("changing Shift during a held arrow preserves the first step", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const flag = dialog.getByRole("button", { name: /Join slice 2 / });
    await flag.focus();
    await app.keyboard.down("ArrowRight");
    await app.keyboard.down("Shift");
    await app.keyboard.down("ArrowRight");
    await app.keyboard.up("ArrowRight");
    await app.keyboard.up("Shift");
    await expect.poll(() => edits(mock)).toEqual([{ kind: "triggers", frames: [0, 6000, 15048] }]);
  });

  test("a released flag stays put while a second flag is held", async ({ app, mock }) => {
    const dialog = await blocks(app);
    const first = dialog.getByRole("button", { name: /Join slice 3 / });
    const second = dialog.getByRole("button", { name: /Join slice 2 / });
    await mock.eval("m => m.holdCommand('sampler_command')");
    await first.press("ArrowRight");
    await expect(first).toHaveAccessibleName(/0.188 s/);
    await second.focus();
    await app.keyboard.down("ArrowRight");
    await expect(second).toHaveAccessibleName(/0.313 s/);
    await expect(first).toHaveAccessibleName(/0.188 s/);
    await app.keyboard.up("ArrowRight");
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect.poll(() => edits(mock)).toHaveLength(2);
  });
});
