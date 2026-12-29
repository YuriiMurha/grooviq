import type { Locator, Page } from "@playwright/test";
import { expect, presetValues, project, soundsFor, test } from "./fixture";
import { openPatterns } from "./patternHelpers";
import { nextFrame } from "./rollHelpers";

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
  await page.mouse.move(x + dx, y + dy, { steps: 6 });
}

test("tempo previews are transient and each completed gesture has one inverse", async ({ app, mock }) => {
  const field = app.getByRole("textbox", { name: "BPM", exact: true });
  const stored = async () => (await mock.view()).bpm;
  const heard = () => mock.eval<number>("m => m.state.liveTempo ?? m.view().bpm");
  for (const escape of [true, false]) {
    if (!escape) await field.selectText();
    await drag(app, field, 0, 40);
    await expect(field).toHaveValue("110.00");
    await expect.poll(heard).toBe(110);
    expect(await stored()).toBe(120);
    if (escape) await app.keyboard.press("Escape");
    else await app.evaluate(() => window.dispatchEvent(new Event("blur")));
    await app.mouse.move(30, 180);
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

test("a fresh tempo press recovers a lost release only for its own pointer", async ({ app, mock }) => {
  const field = app.getByRole("textbox", { name: "BPM", exact: true });
  const pointer = (type: string, pointerId: number, clientY: number) =>
    field.dispatchEvent(type, { pointerId, clientY, button: 0, buttons: type === "pointerup" ? 0 : 1 });
  await pointer("pointerdown", 7, 10);
  await pointer("pointerdown", 8, 20);
  await pointer("pointermove", 8, 60);
  await expect(field).toHaveValue("120.00");
  await pointer("pointerdown", 7, 20);
  await pointer("pointermove", 7, 60);
  await expect(field).toHaveValue("110.00");
  await pointer("pointerup", 7, 60);
  await expect.poll(async () => (await mock.view()).bpm).toBe(110);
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
    const editor = app.getByRole("dialog", { name: "Bass synth" });
    await expect(editor).toBeVisible();
    await app.mouse.move(0, 0);
    await app.mouse.up();
    await expect.poll(async () => (await mock.eval<number[]>(live)).map(Math.fround)).toEqual(original.map(Math.fround));
    expect(await mock.eval(stored)).toEqual(original);
    expect((await mock.view()).dirty).toBe(false);
    expect(await mock.calls("project_edit")).toHaveLength(0);
    await app.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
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

for (const param of ["tune", "start"] as const) {
  test(`Escape takes back the sampler ${param} drag before closing its window`, async ({ app, mock }) => {
    await app.getByRole("button", { name: "Edit the Kick sampler" }).click();
    const editor = app.getByRole("dialog", { name: "Kick sampler" });
    const control = editor.locator(`[data-param="${param}"]`);
    const original = Number(await control.getAttribute("aria-valuenow"));
    const heard = () => mock.eval<number>(`m => m.state.liveParams.get("1:${param}")`);
    await drag(app, control, param === "start" ? 50 : 0, param === "start" ? 0 : -40);
    await expect.poll(heard).toBeGreaterThan(original);
    await app.keyboard.press("Escape");
    await expect(editor).toBeVisible();
    await expect(control).toHaveAttribute("aria-valuenow", String(original));
    await app.mouse.move(400, 100);
    await app.mouse.up();
    await expect.poll(heard).toBe(original);
    expect(await mock.calls("project_edit")).toHaveLength(0);
    expect((await mock.view()).dirty).toBe(false);
    await app.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
  });
}

test("Escape drops a rack drag until the next press", async ({ app, mock }) => {
  const knob = app.getByRole("slider", { name: "Kick volume", exact: true });
  await drag(app, knob, 0, -20);
  await expect(knob).toHaveAttribute("aria-valuenow", "1.4");
  await app.keyboard.press("Escape");
  await expect(knob).toHaveAttribute("aria-valuenow", "1");
  await app.mouse.move(0, 0);
  await app.mouse.up();
  expect(await mock.calls("project_edit")).toHaveLength(0);
  expect((await mock.view()).dirty).toBe(false);
  await drag(app, knob, 0, -10);
  await app.mouse.up();
  await expect.poll(async () => (await mock.view()).channels[0].volume).toBe(1.2);
});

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
  const list = await openPatterns(app);
  const row = (name: string) => list.getByRole("button", { name, exact: true });
  await row("New").click();
  await row("New pattern").click();
  await openPatterns(app);
  await row("Rename New pattern").click();
  await list.getByRole("textbox", { name: "Pattern name" }).fill("Bridge");
  await row("Save name").click();
  await expect(row("Bridge")).toHaveAttribute("aria-current", "true");
  await row("Pattern 1").click();
  await openPatterns(app);
  await expect(row("Pattern 1")).toHaveAttribute("aria-current", "true");
  await app.keyboard.press("Escape");
  await app.keyboard.press("F7");
  await expect(app.getByLabel("Piano roll notes")).toBeVisible();
  await openPatterns(app);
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
  const list = await openPatterns(app);
  await list.getByRole("button", { name: "New", exact: true }).click();
  const added = list.getByRole("button", { name: "New pattern", exact: true });
  await added.click();
  await openPatterns(app);
  await expect(added).toHaveAttribute("aria-current", "true");
  await app.getByRole("button", { name: "Record", exact: true }).click();
  await expect.poll(async () => (await mock.view()).recording).toBe(true);
  await openPatterns(app);
  const token = await app.evaluate(async () => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke(name: string, args: object): Promise<{ token: string }> } }).__TAURI_INTERNALS__;
    return (await ipc.invoke("history_head", { undo: true })).token;
  });
  await app.keyboard.press("ControlOrMeta+z");
  await expect(added).toHaveCount(0);
  await expect(list.getByRole("button", { name: "Pattern 1", exact: true })).toHaveAttribute("aria-current", "true");
  expect((await mock.view()).recording).toBe(false);
  expect((await mock.calls("step_history_head")).map(call => call.args.token)).toEqual([token]);
  await app.keyboard.press("ControlOrMeta+Shift+z");
  await expect(added).toBeVisible();
});

test.describe("finishing input before a project command", () => {
  const song = { ...beat, patterns: [beat.pattern, { ...beat.pattern, name: "Other", id: 3 }], nextId: 4 };
  test.use({ seed: { project: song, files: soundsFor(["Kick"]) } });

  for (const source of ["tempo", "knob", "key"] as const) {
    for (const action of ["Undo", "Save", "switch pattern"] as const) {
      test(`${source} enters history before ${action}`, async ({ app, mock }) => {
        const amount = source === "tempo" ? "bpm" : source === "knob" ? "channels[1].synth.filter_cutoff" : "channels[0].volume";
        const read = () => mock.eval<number>(`m => m.view().${amount}`);
        const initial = await read();
        // Keep an older action that must survive the first Undo.
        await app.getByRole("button", { name: "Mute Kick" }).click();
        await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(true);
        if (source === "knob") await app.getByRole("button", { name: "Edit the Bass synth" }).click();
        const control = source === "knob" ? app.getByRole("dialog", { name: "Bass synth" }).locator('[data-param="filter_cutoff"]')
          : source === "tempo" ? app.getByRole("textbox", { name: "BPM", exact: true })
          : app.getByRole("slider", { name: "Kick volume", exact: true });
        await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
        await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
        if (source === "key") {
          await control.focus();
          await app.keyboard.down("ArrowUp");
          await app.keyboard.down("ArrowUp");
        } else {
          await control.dispatchEvent("wheel", { deltaY: -80, bubbles: true, cancelable: true });
        }
        await app.clock.runFor(32);
        const preview = async () => source === "tempo" ? Number(await control.inputValue()) : Number(await control.getAttribute("aria-valuenow"));
        await expect.poll(preview).toBeGreaterThan(initial);
        const shown = await preview();
        expect(await read()).toBe(initial);
        if (action === "Undo") {
          await app.keyboard.press("ControlOrMeta+z");
          await expect.poll(async () => (await mock.calls("arrangement_history")).length).toBe(1);
          await app.clock.runFor(500);
          expect((await mock.view()).channels[0].mute).toBe(true);
          expect(await read()).toBe(initial);
          await app.keyboard.press("ControlOrMeta+Shift+z");
          await expect.poll(read).toBeCloseTo(shown, 3);
        } else if (action === "Save") {
          await mock.eval("m => m.queueDialog('/qa/adjust.grooviq')");
          await app.keyboard.press("ControlOrMeta+s");
          await expect.poll(async () => (await mock.view()).path).toBe("/qa/adjust.grooviq");
          expect(await mock.eval<number>(`m => m.file('/qa/adjust.grooviq').project.${amount}`)).toBeCloseTo(shown, 3);
        } else {
          await (await openPatterns(app)).getByRole("button", { name: "Other", exact: true }).click();
          await expect.poll(() => mock.eval("m => m.view().pattern.id")).toBe(3);
          expect(await read()).toBeCloseTo(shown, 3);
        }
        if (source === "key") await app.keyboard.up("ArrowUp");
        await app.clock.runFor(500);
        expect(await read()).toBeCloseTo(shown, 3);
      });
    }
  }

  test("a released knob already in the queue survives Save", async ({ app, mock }) => {
    await mock.eval("m => m.holdCommand('project_edit')");
    let shown: number;
    try {
      await app.getByRole("button", { name: "Mute Kick" }).click();
      await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
      // The synth window can cover the rack’s mute button. Open it after muting.
      await app.getByRole("button", { name: "Edit the Bass synth" }).click();
      const knob = app.getByRole("dialog", { name: "Bass synth" }).locator('[data-param="filter_cutoff"]');
      await drag(app, knob, 0, -30);
      // The last move is drawn on the next frame.
      await nextFrame(app);
      shown = Number(await knob.getAttribute("aria-valuenow"));
      await app.mouse.up();
      await mock.eval("m => m.queueDialog('/qa/busy.grooviq')");
      await app.keyboard.press("ControlOrMeta+s");
      expect(await mock.calls("project_save_as")).toHaveLength(0);
    } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
    await expect.poll(async () => (await mock.view()).path).toBe("/qa/busy.grooviq");
    expect(await mock.eval<number>("m => m.file('/qa/busy.grooviq').project.channels[1].synth.filter_cutoff")).toBeCloseTo(shown, 3);
  });
});

for (const end of ["Tab", "Meta", "window blur", "Escape"] as const) {
  test(`a tempo key followed by ${end} ends once without the original keyup`, async ({ app, mock }) => {
    const field = app.getByRole("textbox", { name: "BPM", exact: true });
    await field.focus();
    await app.keyboard.down("ArrowUp");
    await expect(field).toHaveValue("121.00");
    await expect.poll(() => mock.eval("m => m.state.liveTempo")).toBe(121);
    if (end === "window blur") await app.evaluate(() => window.dispatchEvent(new Event("blur")));
    else await app.keyboard.press(end);
    const bpm = end === "Escape" ? 120 : 121;
    await expect.poll(async () => (await mock.view()).bpm).toBe(bpm);
    await expect(field).toHaveValue(bpm.toFixed(2));
    await app.keyboard.up("ArrowUp");
    expect((await mock.calls("project_edit")).map(call => call.args.edit)).toEqual(
      end === "Escape" ? [] : [{ kind: "setTempo", bpm }],
    );
  });
}

test("modified arrow presses do not start a tempo adjustment", async ({ app, mock }) => {
  const field = app.getByRole("textbox", { name: "BPM", exact: true });
  for (const modifier of ["Alt", "Control", "Meta"]) await field.press(modifier + "+ArrowUp");
  await expect(field).toHaveValue("120.00");
  expect(await mock.calls("tempo_live")).toEqual([]);
  expect(await mock.calls("project_edit")).toEqual([]);
});

test("a click still selects the tempo for typing and the next click can place the caret", async ({ app, mock }) => {
  const field = app.getByRole("textbox", { name: "BPM", exact: true });
  await field.click();
  await app.keyboard.type("132");
  await expect(field).toHaveValue("132");
  await field.click({ position: { x: 2, y: 8 } });
  await app.keyboard.press("Delete");
  await expect(field).toHaveValue("32");
  await field.press("Enter");
  await expect.poll(async () => (await mock.view()).bpm).toBe(32);
});

for (const next of ["double-click", "ArrowDown", "drag"] as const) {
  test(`rack End followed by ${next} starts with the pending level`, async ({ app, mock }) => {
    const knob = app.getByRole("slider", { name: "Kick volume", exact: true });
    const read = async () => (await mock.view()).channels[0].volume;
    const expected = next === "double-click" ? 1 : next === "ArrowDown" ? 1.95 : 1.8;
    expect(await read()).toBe(1);
    await mock.eval("m => m.holdCommand('project_edit')");
    try {
      await knob.press("End");
      await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
      await expect(knob).toHaveAttribute("aria-valuenow", "2");
      if (next === "double-click") await knob.dblclick();
      else if (next === "ArrowDown") await knob.press("ArrowDown");
      else {
        await drag(app, knob, 0, 10);
        await app.mouse.up();
      }
      await expect(knob).toHaveAttribute("aria-valuenow", String(expected));
      expect(await read()).toBe(1);
    } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
    await expect.poll(async () => (await mock.calls("project_edit")).map(c => c.args.edit)).toEqual([
      expect.objectContaining({ kind: "setChannelMix", volume: 2 }),
      expect.objectContaining({ kind: "setChannelMix", volume: expected }),
    ]);
    await expect.poll(read).toBe(expected);
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(read).toBe(2);
  });
}

test("Escape first cancels a wheel preview and only then closes the synth", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Edit the Bass synth" }).click();
  const editor = app.getByRole("dialog", { name: "Bass synth" });
  const knob = editor.locator('[data-param="filter_cutoff"]');
  await knob.focus();
  const original = Number(await knob.getAttribute("aria-valuenow"));
  await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await knob.dispatchEvent("wheel", { deltaY: -80, bubbles: true, cancelable: true });
  await app.clock.runFor(32);
  const heard = () => mock.eval<number>("m => m.state.liveParams.get('2:filter_cutoff')");
  await expect.poll(heard).toBeGreaterThan(original);
  await app.keyboard.press("Escape");
  await app.clock.runFor(400);
  await expect(editor).toBeVisible();
  await expect(knob).toHaveAttribute("aria-valuenow", String(original));
  await expect.poll(heard).toBe(original);
  expect(await mock.calls("project_edit")).toHaveLength(0);
  await app.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
});

test.describe("rack input during Open", () => {
  const other = project(["Kick"]);
  other.channels[0].volume = 0.4;
  test.use({ seed: { project: beat, files: { ...soundsFor(["Kick"]), "/qa/new.grooviq": { kind: "project", project: other } } } });

  for (const when of ["key", "drag", "earlier drag"] as const) {
    test(`${when} released after Open cannot edit a reused channel id`, async ({ app, mock }) => {
      const knob = app.getByRole("slider", { name: "Kick volume", exact: true });
      const bass = app.getByRole("button", { name: "Edit the Bass synth" });
      await expect(bass).toBeVisible();
      if (when === "earlier drag") await drag(app, knob, 0, -10);
      await mock.eval("m => { m.queueDialog('/qa/new.grooviq'); m.holdReply('project_open'); }");
      try {
        await app.keyboard.press("ControlOrMeta+o");
        await expect.poll(async () => (await mock.view()).path).toBe("/qa/new.grooviq");
        await expect(bass).toBeVisible();
        if (when === "key") {
          await knob.focus();
          await app.keyboard.down("ArrowUp");
        } else if (when === "drag") await drag(app, knob, 0, -10);
      } finally { await mock.eval("m => m.releaseReply('project_open')"); }
      await expect(bass).toHaveCount(0);
      if (when === "key") await app.keyboard.up("ArrowUp");
      else await app.mouse.up();
      await expect(knob).toHaveAttribute("aria-valuenow", "0.4");
      expect((await mock.view()).channels[0].volume).toBe(0.4);
      expect((await mock.calls("project_edit")).map(c => c.args.edit)).not.toContainEqual(expect.objectContaining({ kind: "setChannelMix" }));
    });
  }
});

test("queued rack edits preserve the other mix controls and undo one at a time", async ({ app, mock }) => {
  const initial = { volume: 1, pan: 0, mute: false, solo: false };
  const raised = { ...initial, volume: 2 };
  const panned = { ...raised, pan: -1 };
  const muted = { ...panned, mute: true };
  const soloed = { ...muted, solo: true };
  const kick = async () => (await mock.view()).channels[0];

  await mock.eval("m => m.holdCommand('project_edit')");
  try {
    await app.getByRole("button", { name: "Mute Bass", exact: true }).click();
    await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
    await app.getByRole("slider", { name: "Kick volume" }).press("End");
    await app.getByRole("slider", { name: "Kick pan" }).press("Home");
    await app.getByRole("button", { name: "Mute Kick", exact: true }).click();
    await app.getByRole("button", { name: "Solo Kick", exact: true }).click();
    expect(await kick()).toMatchObject(initial);
    expect(await mock.calls("project_edit")).toHaveLength(1);
  } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }

  await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(5);
  expect((await mock.calls("project_edit")).slice(1).map(call => call.args.edit)).toEqual(
    [raised, panned, muted, soloed].map(mix => ({ kind: "setChannelMix", channel: 1, ...mix })),
  );
  expect(await kick()).toMatchObject(soloed);
  for (const previous of [muted, panned, raised, initial]) {
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(kick).toMatchObject(previous);
  }
  expect((await mock.view()).channels[1].mute).toBe(true);
});
