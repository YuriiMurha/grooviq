import type { Locator, Page } from "@playwright/test";
import { expect, presetValues, project, soundsFor, test } from "./fixture";

const beat = project(["Kick"]);
beat.channels.push({
  id: 2, name: "Bass", color: 2, sample: null, volume: 1, pan: 0, mute: false,
  solo: false, sampler: {}, kind: "synth", synth: presetValues("808 Glide"), preset: "808 Glide",
});
beat.nextId = 3;
test.use({ seed: { project: beat, files: soundsFor(["Kick"]) } });

async function drag(page: Page, target: Locator, dx: number, dy: number) {
  await target.hover();
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  if (await target.evaluate(node => node instanceof HTMLInputElement)) await expect(target).toBeFocused();
  await page.mouse.move(x + dx, y + dy, { steps: 6 });
}

test("tempo previews are transient and each completed gesture has one inverse", async ({ app, mock }) => {
  const field = app.getByRole("textbox", { name: "BPM", exact: true });
  const stored = async () => (await mock.view()).bpm;
  const heard = () => mock.eval<number>("m => m.state.liveTempo ?? m.view().bpm");
  for (const escape of [true, false]) {
    await drag(app, field, 0, 40);
    await expect(field).toHaveValue("110.00");
    await expect.poll(heard).toBe(110);
    expect(await stored()).toBe(120);
    if (escape) await app.keyboard.press("Escape");
    else await app.evaluate(() => window.dispatchEvent(new Event("blur")));
    await app.mouse.up();
    await expect.poll(heard).toBe(120);
    expect(await stored()).toBe(120);
  }
  await drag(app, field, 0, 40);
  await app.mouse.up();
  await expect.poll(stored).toBe(110);
  await field.hover();
  await app.mouse.wheel(0, -80);
  await app.mouse.wheel(0, -80);
  await expect.poll(stored).toBe(114);
  // WebKit can leave the text field focused after a wheel gesture. Undo there edits text.
  await field.blur();
  for (const bpm of [110, 120]) {
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(stored).toBe(bpm);
    await expect.poll(heard).toBe(bpm);
  }
});

test("a drag released behind a busy queue commits its final value without a late preview", async ({ app, mock }) => {
  const field = app.getByRole("textbox", { name: "BPM", exact: true });
  await mock.eval("m => m.holdCommand('project_edit')");
  try {
    await field.fill("125");
    await field.press("Enter");
    await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
    await drag(app, field, 0, 40);
    await expect(field).toHaveValue("115.00");
    await app.mouse.up();
    expect((await mock.view()).bpm).toBe(120);
  } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
  await expect.poll(async () => (await mock.view()).bpm).toBe(115);
  expect(await mock.calls("tempo_live")).toEqual([]);
  expect((await mock.calls("project_edit")).map(call => call.args.edit)).toEqual([
    { kind: "setTempo", bpm: 125 }, { kind: "setTempo", bpm: 115 },
  ]);
});

for (const surface of ["filter", "envelope"] as const) {
  const filter = surface === "filter";
  const ids = filter ? ["filter_cutoff", "filter_res"] : ["amp_decay", "amp_sustain"];
  const move = async (app: Page) => {
    await app.getByRole("button", { name: "Edit the Bass synth" }).click();
    const editor = app.getByRole("dialog", { name: "Bass synth" });
    const target = filter ? editor.locator(".filter-display")
      : editor.getByRole("img", { name: "Amp envelope" }).locator(".env-pt").nth(1);
    await expect(target).toBeVisible();
    await drag(app, target, filter ? 40 : -20, -30);
  };
  const stored = `m => ${JSON.stringify(ids)}.map(id => m.view().channels[1].synth[id])`;
  const live = `m => ${JSON.stringify(ids)}.map(id => m.state.liveParams.get("2:" + id))`;

  test(`cancelling a diagonal ${surface} drag restores both live values`, async ({ app, mock }) => {
    const original = await mock.eval<number[]>(stored);
    await move(app);
    await expect.poll(async () => (await mock.eval<number[]>(live)).every((v, i) =>
      Number.isFinite(v) && Math.abs(v - original[i]) > 0.001)).toBe(true);
    expect(await mock.eval(stored)).toEqual(original);
    await app.keyboard.press("Escape");
    await app.mouse.up();
    await expect.poll(async () => (await mock.eval<number[]>(live)).map(Math.fround)).toEqual(original.map(Math.fround));
    expect(await mock.eval(stored)).toEqual(original);
    expect((await mock.view()).dirty).toBe(false);
  });

  test(`dragging both ${surface} axes produces one reversible change`, async ({ app, mock }) => {
    const values = () => mock.eval<number[]>(stored);
    const original = await values();
    await move(app);
    expect(await values()).toEqual(original);
    await app.mouse.up();
    await expect.poll(async () => (await values()).every((v, i) =>
      i === 0 && !filter ? v < original[i] : v > original[i])).toBe(true);
    const moved = await values();
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(values).toEqual(original);
    await app.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(values).toEqual(moved);
  });
}

for (const target of ["volume", "filter", "marker"] as const) {
  test(`holding PageUp on the ${target} commits once on release`, async ({ app, mock }) => {
    if (target !== "volume") {
      await app.getByRole("button", { name: target === "filter" ? "Edit the Bass synth" : "Edit the Kick sampler" }).click();
    }
    const slider = target === "filter"
      ? app.getByRole("dialog", { name: "Bass synth" }).locator('[data-param="filter_cutoff"]')
      : app.getByRole("slider", { name: target === "volume" ? "Kick volume" : "Kick region start", exact: true });
    const read = () => mock.eval<number>(target === "filter" ? "m => m.view().channels[1].synth.filter_cutoff"
      : target === "volume" ? "m => m.view().channels[0].volume" : "m => m.view().channels[0].sampler.start");
    const start = await read();
    await slider.focus();
    for (let i = 0; i < 3; i++) await app.keyboard.down("PageUp");
    expect(await read()).toBe(start);
    await app.keyboard.up("PageUp");
    await expect.poll(read).toBeGreaterThan(start);
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(read).toBe(start);
  });
}

test("renaming an inactive pattern refreshes its row through Undo and Redo and leaves the roll alone", async ({ app, mock }) => {
  const rail = app.getByRole("complementary", { name: "Patterns" });
  const row = (name: string) => rail.getByRole("button", { name, exact: true });
  await row("New").click();
  await row("New pattern").click();
  await row("Rename").click();
  await rail.getByRole("textbox", { name: "Pattern name" }).fill("Bridge");
  await row("Save name").click();
  await expect(row("Bridge")).toHaveAttribute("aria-current", "true");
  await row("Pattern 1").click();
  await expect(row("Pattern 1")).toHaveAttribute("aria-current", "true");
  await app.keyboard.press("F7");
  await expect(app.getByLabel("Piano roll notes")).toBeVisible();
  const active = await mock.view();
  const reads = (await mock.calls("pattern_notes")).length;
  for (const [shortcut, expected] of [["ControlOrMeta+z", "New pattern"], ["ControlOrMeta+Shift+z", "Bridge"]] as const) {
    await app.keyboard.press(shortcut);
    await expect(row(expected)).toBeVisible();
    await expect(row("Pattern 1")).toHaveAttribute("aria-current", "true");
    expect((await mock.view()).notesRevision).toBe(active.notesRevision);
    expect(await mock.calls("pattern_notes")).toHaveLength(reads);
  }
});

test("Undo of the selected new pattern waits for recording to stop and retries its token", async ({ app, mock }) => {
  const rail = app.getByRole("complementary", { name: "Patterns" });
  await rail.getByRole("button", { name: "New", exact: true }).click();
  const added = rail.getByRole("button", { name: "New pattern", exact: true });
  await added.click();
  await expect(added).toHaveAttribute("aria-current", "true");
  await app.getByRole("button", { name: "Record", exact: true }).click();
  await expect.poll(async () => (await mock.view()).recording).toBe(true);
  const token = await app.evaluate(async () => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke(name: string, args: object): Promise<{ token: string }> } }).__TAURI_INTERNALS__;
    return (await ipc.invoke("history_head", { undo: true })).token;
  });
  await app.keyboard.press("ControlOrMeta+z");
  await expect(added).toHaveCount(0);
  expect((await mock.view()).recording).toBe(false);
  expect((await mock.calls("step_history_head")).map(call => call.args.token)).toEqual([token]);
  await app.keyboard.press("ControlOrMeta+Shift+z");
  await expect(added).toBeVisible();
});
