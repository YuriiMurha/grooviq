import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { MockSeed } from "./mockTauri";
import type { SamplerRequest } from "../src/api/sampler";
import { expect, project, soundsFor, test, type Mock } from "./fixture";
import { nextFrame } from "./rollHelpers";

const beat = project(["Loop", "Short"]);
const frames = 192000;
beat.channels[0].frames = frames;
beat.channels[0].sample = "/qa/sounds/" + "Long percussion recording ".repeat(8) + "Loop.wav";
beat.channels[0].sampler = { start: 0.375, end: 0.75 };
beat.channels[1].recipe = {
  start: 0, end: 48000, fadeIn: 0, fadeOut: 0, tempo: null, key: null, level: 1,
  mode: { kind: "one", slice: "9007199254740993" },
  slices: [60, 65, 62].map((key, i) => ({
    start: 16000 * i, trigger: 16000 * i, key,
    settings: { slice: String(9007199254740992n + BigInt(i)), cents: 100 * i, gain: 1, muted: false, reverse: i === 1, fadeOut: 0 },
  })),
};
test.use({ seed: { project: beat, files: soundsFor(["Loop", "Short"]), audioLog: [] }, reducedMotion: "reduce" });

async function open(app: Page, name = "Loop") {
  await app.getByRole("button", { name: `Edit the ${name} sampler` }).press("Enter");
  const editor = app.getByRole("dialog", { name: name + " sampler" });
  await expect(editor.getByRole("img", { name: /waveform/ })).toBeVisible();
  return editor;
}

const peaks = async (mock: Mock) => (await mock.calls("sampler_command"))
  .map(c => c.args.request as SamplerRequest).filter(r => r.kind === "peaks");
const samplerEdits = async (mock: Mock) => (await mock.calls("sampler_command"))
  .map(c => c.args.request as SamplerRequest).filter(r => r.kind === "plan" || r.kind === "apply");

test("the first sampler leaves Sounds usable and a long filename cannot push zoom out of reach", async ({ app }) => {
  const editor = await open(app);
  const panel = await app.getByRole("complementary", { name: "Sound browser" }).boundingBox();
  expect((await editor.boundingBox())!.x).toBeGreaterThanOrEqual(panel!.x + panel!.width);
  for (const [width, height] of [[900, 560], [640, 400]]) {
    await app.setViewportSize({ width, height });
    const zoom = editor.getByRole("button", { name: "Zoom in" });
    await expect(zoom).toBeInViewport({ ratio: 1 });
    await zoom.click();
    await expect(editor.getByRole("slider", { name: "Scroll waveform" })).toBeVisible();
    await editor.getByRole("button", { name: "Fit whole sample" }).click();
  }
});

test("a short cut sample opens on its assigned key and navigation leaves One alone", async ({ app, mock }) => {
  const editor = await open(app, "Short");
  const keys = editor.getByRole("group", { name: "Slice keys" });
  const selected = keys.getByRole("button", { pressed: true });
  await expect(selected).toHaveAccessibleName(/Slice 6, F4, .*reversed/);
  await keys.getByRole("button", { name: /Slice 1,/ }).click();
  await expect(selected).toBeFocused();
  await app.keyboard.press("ArrowRight");
  await expect(selected).toHaveAccessibleName(/Slice 6, F4/);
  const surface = editor.getByRole("group", { name: /slices$/ });
  await surface.press("ArrowRight");
  await expect(selected).toHaveAccessibleName(/Slice 3, D4/);
  await selected.press("ArrowLeft");
  await expect(selected).toHaveAccessibleName(/Slice 6, F4/);
  await surface.press("Home");
  await app.keyboard.press("Escape");
  await expect(app.getByRole("button", { name: "Edit the Short sampler" })).toBeFocused();
  await open(app, "Short");
  await expect(selected).toHaveAccessibleName(/Slice 6, F4/);
  expect((await mock.view()).dirty).toBe(false);
});

for (const action of ["Home", "pan"]) test(`Start retains focus and Escape after ${action} moves it off screen`, async ({ app }) => {
  const dialog = await open(app);
  await dialog.getByRole("button", { name: "Zoom in" }).click();
  const grip = dialog.getByRole("slider", { name: /region start/i });
  await grip.focus();
  if (action === "Home") {
    await app.keyboard.press("Home");
    await expect(dialog.getByRole("slider", { name: "Scroll waveform" })).toHaveValue("0");
  } else {
    await grip.dispatchEvent("wheel", { shiftKey: true, deltaY: 5000 });
    await expect(dialog.getByRole("slider", { name: "Scroll waveform" })).toHaveValue("96000");
    // Switching apps sends focusout but leaves the grip as the document's active element.
    await grip.dispatchEvent("focusout", { bubbles: true });
    await app.evaluate(() => window.dispatchEvent(new Event("blur")));
    await nextFrame(app);
  }
  await expect(grip).toBeFocused();
  await expect(grip).toBeInViewport();
  await app.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("global Reverse changes the direction heard on each key, including reversed slices", async ({ app }) => {
  const dialog = await open(app, "Short");
  await dialog.getByRole("radio", { name: "Sound" }).click();
  await dialog.locator('[data-param="reverse"]').click();
  await dialog.getByRole("radio", { name: "Blocks" }).click();
  const keys = dialog.getByRole("group", { name: "Slice keys" });
  await expect(keys.getByRole("button", { pressed: true })).toHaveAccessibleName(/Slice 6, .*forward/);
  await expect(keys.getByRole("button", { name: /Slice 1, .*reversed/ })).toBeVisible();
});

test("Sound retains the instrument parameters and the chosen face belongs to one channel", async ({ app, mock }) => {
  const editor = await open(app);
  await editor.getByRole("radio", { name: "Sound" }).click();
  const ids = await editor.locator("[data-param]").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-param")).sort());
  const stored = await mock.eval<string[]>("m => Object.keys(m.view().channels[0].sampler).sort()");
  expect(ids).toEqual(stored);
  await editor.getByRole("button", { name: /Close the/ }).click();
  await open(app);
  await expect(editor.getByRole("slider", { name: "Filter cutoff" })).toBeVisible();
  await editor.getByRole("button", { name: /Close the/ }).click();
  await expect((await open(app, "Short")).getByRole("group", { name: "Slice keys" })).toBeVisible();
});

test("rapid zoom reads the final source range and Shift-wheel pans without a project edit", async ({ app, mock }) => {
  await app.clock.install();
  const editor = await open(app);
  const surface = editor.getByRole("group", { name: /slices$/ });
  await app.clock.pauseAt(new Date((await app.evaluate(() => Date.now())) + 1000));
  await surface.evaluate(el => {
    const rect = el.getBoundingClientRect();
    for (let i = 0; i < 2; i++) el.dispatchEvent(new WheelEvent("wheel", {
      ctrlKey: true, deltaY: -Math.log(2) / 0.002, clientX: rect.left + rect.width / 2, bubbles: true,
    }));
  });
  await app.clock.runFor(99);
  expect(await peaks(mock)).toHaveLength(0);
  await app.clock.runFor(40);
  await expect.poll(() => peaks(mock)).toHaveLength(1);
  const [detail] = await peaks(mock);
  expect(detail.start).toBeCloseTo(72000, -2);
  expect(detail.end).toBeCloseTo(120000, -2);
  await surface.dispatchEvent("wheel", { shiftKey: true, deltaY: 5000 });
  await app.clock.runFor(150);
  await expect.poll(() => peaks(mock)).toHaveLength(2);
  expect((await peaks(mock))[1].end).toBe(frames);
  await editor.getByRole("button", { name: "Fit whole sample" }).press("Enter");
  await app.clock.runFor(150);
  expect(await peaks(mock)).toHaveLength(2);
  expect((await mock.view()).dirty).toBe(false);
});

test("Start in the zoomed wave commits once, Escape and a late release cancel", async ({ app, mock }) => {
  const editor = await open(app);
  await editor.getByRole("button", { name: "Zoom in" }).click();
  const marker = editor.getByRole("slider", { name: /region start/i });
  const width = (await editor.getByRole("img", { name: /waveform/ }).boundingBox())!.width;
  async function drag() {
    const box = (await marker.boundingBox())!;
    await app.mouse.move(box.x + box.width / 2, box.y + 6);
    await app.mouse.down();
    await app.mouse.move(box.x + box.width / 2 + width / 4, box.y + 6, { steps: 4 });
  }
  await drag();
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await nextFrame(app);
  await expect(marker).toHaveAttribute("aria-valuenow", "0.375");
  expect(await mock.calls("project_edit")).toHaveLength(0);
  await drag();
  await app.mouse.up();
  await expect.poll(() => mock.calls("project_edit")).toHaveLength(1);
  const stored = await mock.eval<number>("m => m.view().channels[0].sampler.start");
  expect(Math.abs(stored - 0.5)).toBeLessThan(1 / width);
  await editor.getByRole("radio", { name: "Sound" }).click();
  await expect(marker).toHaveAttribute("aria-valuenow", String(Number(stored.toFixed(4))));
});

test.describe("native cut with two written keys", () => {
  const { editor, write } = JSON.parse(readFileSync(new URL("../../../tests/fixtures/sampler-replay.json", import.meta.url), "utf8")) as {
    editor: NonNullable<MockSeed["samplerEditor"]>;
    write: NonNullable<MockSeed["samplerWrite"]>;
  };
  const initial = project(["Loop"], {}, { bpm: 140 });
  initial.channels[0].frames = editor.frames;
  initial.channels[0].recipe = { ...editor.cut.recipe, start: 3000 };
  initial.pattern.notes = write.notes!;
  // With 800 CSS pixels of wave, both recorded trim positions fall on whole pixels.
  test.use({ viewport: { width: 890, height: 640 }, seed: { project: initial, samplerEditor: editor, audioLog: [] } });
  const end = (mock: Mock) => mock.eval<number>("m => m.state.project.channels[0].recipe.end");
  const decisions = async (mock: Mock) => (await mock.calls("sampler_command"))
    .map(c => c.args.request as SamplerRequest).filter(r => r.kind === "apply").map(r => r.decision);

  async function trim(app: Page, target: number) {
    const marker = app.getByRole("slider", { name: /region end/i });
    const box = (await marker.boundingBox())!;
    const before = Number(await marker.getAttribute("aria-valuenow"));
    const wave = await app.getByRole("img", { name: /Loop.*waveform/ }).boundingBox();
    const x = box.x + box.width / 2;
    await app.mouse.move(x, box.y + 6);
    await app.mouse.down();
    await app.mouse.move(x + wave!.width * (target / editor.frames - before), box.y + 6, { steps: 4 });
    await app.mouse.up();
  }

  test("confirm only the trim that silences a key and Undo restores both the wave and Sound", async ({ app, mock }) => {
    const dialog = await open(app);
    const notes = await mock.eval("m => m.state.project.pattern.notes");
    await trim(app, 21000);
    await expect.poll(() => end(mock)).toBe(21000);
    const marker = dialog.getByRole("slider", { name: /region end/i });
    await expect(marker).toHaveAttribute("aria-valuenow", "0.875");
    await trim(app, 12000);
    const question = app.getByRole("dialog", { name: /Trim Loop/ });
    await expect(question).toBeVisible();
    expect(await end(mock)).toBe(21000);
    await app.keyboard.press("Escape");
    await expect(marker).toHaveAttribute("aria-valuenow", "0.875");
    await expect(marker).toBeFocused();
    await trim(app, 12000);
    await question.getByRole("button", { name: "Apply trim" }).click();
    await expect.poll(() => end(mock)).toBe(12000);
    expect(await decisions(mock)).toEqual(["apply", "discard", "confirm"]);
    expect(await mock.eval("m => m.state.project.pattern.notes")).toEqual(notes);
    await app.getByRole("button", { name: /Undo:.*Loop/ }).click();
    await expect.poll(() => end(mock)).toBe(21000);
    await expect(marker).toHaveAttribute("aria-valuenow", "0.875");
    await dialog.getByRole("radio", { name: "Sound" }).click();
    await expect(marker).toHaveAttribute("aria-valuenow", "0.875");
  });

  test("a refused or failed Apply clears the trim preview and reports exactly once", async ({ app, mock }) => {
    const dialog = await open(app);
    const marker = dialog.getByRole("slider", { name: /region end/i });
    const messages = app.getByRole("status", { name: "Messages" });
    const dismiss = messages.getByRole("button", { name: "Dismiss" });
    for (const failure of ["notes changed", "queue full"]) {
      await trim(app, 12000);
      const apply = app.getByRole("button", { name: "Apply trim" });
      await expect(apply).toBeVisible();
      await expect(marker).toHaveAttribute("aria-valuenow", "0.5");
      if (failure === "notes changed") {
        await mock.eval("m => m.addNote({ channel: 1, key: 61, tick: 1440, length: 60, velocity: 1 })");
      } else {
        await mock.eval("m => m.refuseNext('sampler_command', 'queue full')");
      }
      await apply.click();
      await expect(marker).toHaveAttribute("aria-valuenow", "1");
      await expect(messages).toContainText(failure);
      await expect(dismiss).toHaveCount(1);
      expect(await end(mock)).toBe(editor.frames);
      await dismiss.click();
    }
    expect(await decisions(mock)).toEqual(["confirm", "confirm"]);
  });

  test("Apply publishes the accepted trim before a delayed view refresh", async ({ app, mock }) => {
    const dialog = await open(app);
    const views = async () => (await mock.calls("sampler_command")).filter(c => (c.args.request as SamplerRequest).kind === "view").length;
    const seen = await views();
    await mock.eval(`m => {
      const shell = window.__TAURI_INTERNALS__, invoke = shell.invoke;
      shell.invoke = async (command, args) => {
        const reply = await invoke(command, args);
        if (command === "sampler_command" && args.request.kind === "apply") m.holdCommand(command);
        return reply;
      };
    }`);
    await trim(app, 21000);
    await expect.poll(views).toBeGreaterThan(seen);
    const marker = dialog.getByRole("slider", { name: /region end/i });
    await expect(marker).toHaveAttribute("aria-disabled", "false");
    await nextFrame(app);
    expect(await marker.getAttribute("aria-valuenow")).toBe("0.875");
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await expect(marker).toHaveAttribute("aria-valuenow", "0.875");
  });

  test("closing a sampler while its plan is pending cannot submit the edit", async ({ app, mock }) => {
    const dialog = await open(app);
    await mock.eval("m => m.holdCommand('sampler_command')");
    await trim(app, 21000);
    await expect.poll(async () => (await mock.calls("sampler_command"))
      .some(c => (c.args.request as SamplerRequest).kind === "plan")).toBe(true);
    await dialog.getByRole("button", { name: /Close the/ }).click();
    await expect(dialog).toHaveCount(0);
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await open(app);
    await nextFrame(app);
    expect(await decisions(mock)).toEqual([]);
    expect(await end(mock)).toBe(editor.frames);
  });
});

test("a failed view or a quarantined edit locks trim but leaves Loop available", async ({ app, mock }) => {
  async function failedView(name: string) {
    await mock.eval("m => m.refuseNext('sampler_command', 'View failed')");
    const dialog = await open(app, name);
    await expect(app.getByRole("status", { name: "Messages" })).toContainText("View failed");
    const marker = dialog.getByRole("slider", { name: /region start/i });
    await expect(marker).toHaveAttribute("aria-disabled", "true");
    await marker.press("ArrowRight");
    await nextFrame(app);
    expect(await samplerEdits(mock)).toHaveLength(0);
    return { dialog, marker };
  }
  const edited = await failedView("Short");
  await edited.dialog.getByRole("button", { name: /Close the/ }).click();
  const { dialog, marker } = await failedView("Loop");
  const box = (await marker.boundingBox())!;
  await app.mouse.move(box.x + box.width / 2, box.y + 6);
  await app.mouse.down();
  await app.mouse.move(box.x + 42, box.y + 6, { steps: 4 });
  await app.mouse.up();
  await nextFrame(app);
  expect(await samplerEdits(mock)).toHaveLength(0);
  expect(await mock.calls("project_edit")).toHaveLength(0);
  await expect(marker).toHaveAttribute("aria-valuenow", "0.375");
  await dialog.getByRole("slider", { name: /loop start/i }).press("ArrowRight");
  await expect.poll(() => mock.calls("project_edit")).toHaveLength(1);
  expect(await mock.eval("m => m.view().channels[0].sampler.loop_start")).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: /Close the/ }).click();

  await mock.eval(`m => {
    const shell = window.__TAURI_INTERNALS__, invoke = shell.invoke;
    shell.invoke = async (command, args) => {
      const reply = await invoke(command, args);
      if (command === "sampler_command" && args.request.kind === "view") reply.state.quarantined = true;
      return reply;
    };
  }`);
  const locked = (await open(app)).getByRole("slider", { name: /region start/i });
  await expect(locked).toHaveAttribute("aria-disabled", "true");
  await locked.press("ArrowRight");
  await nextFrame(app);
  expect(await samplerEdits(mock)).toHaveLength(0);
  expect(await mock.calls("project_edit")).toHaveLength(1);
});

test.describe("a missing sample", () => {
  const song = project(["Missing", "Cut"]);
  song.channels.forEach(c => { c.embedded = false; });
  song.channels[1].recipe = beat.channels[1].recipe;
  test.use({ seed: { project: song, files: { "/qa/Long.wav": { kind: "sample", seconds: 4 } }, audioLog: [] } });
  test("trim waits for the sampler view and stays off without the edited length", async ({ app, mock }) => {
    await mock.eval("m => m.holdCommand('sampler_command')");
    await app.getByRole("button", { name: "Edit the Cut sampler" }).click();
    const marker = app.getByRole("slider", { name: /region end/i });
    await expect(marker).toHaveAttribute("aria-disabled", "true");
    await expect.poll(() => mock.calls("sampler_command")).toHaveLength(1);
    await mock.eval("m => m.releaseCommand('sampler_command')");
    await nextFrame(app);
    await expect(marker).toHaveAttribute("aria-disabled", "true");
    await marker.press("ArrowLeft");
    await nextFrame(app);
    expect(await samplerEdits(mock)).toHaveLength(0);
  });

  test("the recovered length decides the first face after relink", async ({ app, mock }) => {
    await app.getByRole("button", { name: "Edit the Missing sampler" }).click();
    await mock.eval("m => m.queueDialog('/qa/Long.wav')");
    await app.getByRole("button", { name: "Relink Missing" }).click();
    await expect(app.getByRole("group", { name: "Slice keys" })).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(app.getByRole("dialog", { name: "Missing sampler" })).toHaveCount(0);
  });
});
