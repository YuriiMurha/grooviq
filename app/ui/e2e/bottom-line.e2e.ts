import { openPatterns } from "./patternHelpers";
import type { Page } from "@playwright/test";
import { resizeWorkspace } from "./workspaceHelpers";
import { clickCell, expect, project, soundsFor, test } from "./fixture";

async function pauseClock(app: Page) {
  await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
}

const beat = project(["Kick"]);
beat.channels[0].sampler = { voice_mode: 1, glide: 120 };
test.use({ seed: { project: beat, files: { ...soundsFor(["Kick"]),
  "/qa/other.grooviq": { kind: "project", project: project(["Snare"]) } } } });

test("one head read per accepted step and none during playback, with checked keyboard Undo", async ({ app, mock }) => {
  const button = app.getByRole("button", { name: /^Undo/ });
  const reads = async () => (await mock.calls("history_head")).length;
  await expect(button).toBeDisabled();
  const initial = await reads();
  await clickCell(app, 0, 4);
  await expect(button).toBeEnabled();
  expect(await reads()).toBe(initial + 1);
  await app.getByRole("button", { name: "Play", exact: true }).click();
  const position = app.getByRole("timer", { name: "Position" });
  const start = await position.textContent();
  await expect.poll(() => position.textContent()).not.toBe(start);
  await app.getByRole("button", { name: "Stop", exact: true }).click();
  expect(await reads()).toBe(initial + 1);
  await button.press("Enter");
  await expect.poll(async () => (await mock.view()).pattern.cells["1"][4]).toBeNull();
  await expect(button).toBeDisabled();
  await expect.poll(reads).toBe(initial + 2);
  expect(await mock.calls("step_history_head")).toHaveLength(1);
  expect(await mock.calls("arrangement_history")).toHaveLength(0);
  await app.keyboard.press("ControlOrMeta+Shift+z");
  await expect(button).toBeEnabled();
  expect((await mock.view()).pattern.cells["1"][4]).not.toBeNull();
  expect(await reads()).toBe(initial + 3);
});

test("a held adjustment, pending reply and recording all retire the earlier action", async ({ app, mock }) => {
  const button = app.getByRole("button", { name: /^Undo/ });
  await clickCell(app, 0, 0);
  await expect(button).toBeEnabled();
  const volume = app.getByRole("slider", { name: "Kick volume", exact: true });
  const action = app.locator(".undo-action");
  const previous = await action.textContent();
  await volume.focus();
  await pauseClock(app);
  await mock.eval("m => m.holdCommand('project_edit')");
  try {
    await app.keyboard.down("ArrowUp");
    await expect(button).toBeDisabled();
    await app.clock.runFor(149);
    expect(await action.textContent()).toBe(previous);
    await app.clock.runFor(1);
    await expect.poll(() => action.textContent()).not.toBe(previous);
    expect(await action.textContent()).toBeTruthy();
    await app.keyboard.up("ArrowUp");
    await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(2);
    await expect(button).toBeDisabled();
  } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
  await expect(button).toBeEnabled();
  const record = app.getByRole("button", { name: "Record", exact: true });
  await record.click();
  await expect.poll(async () => (await mock.view()).recording).toBe(true);
  await expect(button).toBeDisabled();
  await record.click();
  await expect(button).toBeEnabled();
  await button.click();
  await expect.poll(async () => (await mock.view()).channels[0].volume).toBe(1);
  expect((await mock.view()).pattern.cells["1"][0]).not.toBeNull();
});

test("an edit committed on blur cannot replace the target under a pending click", async ({ app, mock }) => {
  await clickCell(app, 0, 1);
  const button = app.getByRole("button", { name: /^Undo/ });
  await expect(button).toBeEnabled();
  const bpm = app.getByRole("textbox", { name: "BPM", exact: true });
  await bpm.fill("135");
  await button.hover();
  await app.mouse.down();
  try {
    await expect.poll(async () => (await mock.view()).bpm).toBe(135);
    await expect(button).toBeEnabled();
  } finally { await app.mouse.up(); }
  expect(await mock.calls("step_history_head")).toHaveLength(0);
  await button.click();
  await expect.poll(async () => (await mock.view()).bpm).toBe(120);
  expect((await mock.view()).pattern.cells["1"][1]).not.toBeNull();
});

test("Open clears the previous project's history during and after replacement", async ({ app, mock }) => {
  await clickCell(app, 0, 2);
  const button = app.getByRole("button", { name: /^Undo/ });
  await expect(button).toBeEnabled();
  await mock.eval("m => { m.queueDialog('/qa/other.grooviq'); m.holdReply('project_open'); }");
  try {
    await app.keyboard.press("ControlOrMeta+o");
    await app.getByRole("button", { name: /Don.t save/i }).click();
    await expect.poll(async () => (await mock.view()).path).toBe("/qa/other.grooviq");
    await expect(button).toBeDisabled();
    await expect(app.locator(".undo-action")).toBeEmpty();
  } finally { await mock.eval("m => m.releaseReply('project_open')"); }
  await expect(app.getByRole("slider", { name: "Snare volume" })).toBeVisible();
  await expect(button).toBeDisabled();
});

test("a stale button is refused without undoing a later native change", async ({ app, mock }) => {
  const button = app.getByRole("button", { name: /^Undo/ });
  await clickCell(app, 0, 3);
  await expect(button).toBeEnabled();
  // Commit outside the displayed view so that only native token validation can catch it.
  await app.evaluate(async generation => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke(name: string, args: object): Promise<unknown> } }).__TAURI_INTERNALS__;
    await ipc.invoke("project_edit", { generation, edit: { kind: "setTempo", bpm: 105 } });
  }, (await mock.view()).generation);
  const before = (await mock.calls("history_head")).length;
  await button.click();
  // The refusal publishes a view and the failed command also checks the native head.
  await expect.poll(async () => (await mock.calls("history_head")).length).toBe(before + 2);
  expect((await mock.view()).bpm).toBe(105);
  expect((await mock.view()).pattern.cells["1"][3]).not.toBeNull();
  expect(await mock.calls("arrangement_history")).toHaveLength(0);
  // The shared transition barrier reports a prior refusal once. It must
  // never turn that acknowledgement into an unchecked retry.
  await button.click();
  expect(await mock.calls("step_history_head")).toHaveLength(1);
  await button.click();
  await expect.poll(async () => (await mock.view()).bpm).toBe(120);
  const calls = await mock.calls("step_history_head");
  expect(calls).toHaveLength(2);
  expect(calls[0].args.token).not.toBe(calls[1].args.token);
});

test("Stop and Play bypass a delayed recording fence, a second press begins a new take after it", async ({ app, mock }) => {
  const record = app.getByRole("button", { name: "Record", exact: true });
  const play = app.getByRole("button", { name: "Play", exact: true });
  const stop = app.getByRole("button", { name: "Stop", exact: true });
  await record.click();
  await play.click();
  await expect.poll(async () => (await mock.view()).recording).toBe(true);
  await pauseClock(app);
  // Hold before native dispatch so a late settle could still disarm the next take.
  await mock.eval("m => m.holdCommand('pattern_edit')");
  try {
    await record.click();
    await expect.poll(async () => (await mock.calls("pattern_edit")).length).toBe(1);
    await expect(record).toHaveAttribute("aria-pressed", "false");
    await expect(record).toHaveAttribute("aria-busy", "true");
    await record.click();
    await expect(record).toHaveAttribute("aria-pressed", "true");
    await stop.click();
    await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(false);
    await play.click();
    await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(true);
    expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true, false]);
    await app.clock.runFor(2100);
    await expect(record).toHaveAttribute("aria-pressed", "true");
    await expect(record).toHaveAttribute("aria-busy", "true");
    expect((await mock.view()).recording).toBe(false);
    expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true, false]);
  } finally { await mock.eval("m => m.releaseCommand('pattern_edit')"); }
  await expect.poll(async () => (await mock.view()).recording).toBe(true);
  expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true, false, true]);
  await stop.click();
});

for (const restart of [false, true]) {
  test(`a timed-out pattern read leaves no stale action or disarm, restart=${restart}`, async ({ app, mock }) => {
    const record = app.getByRole("button", { name: "Record", exact: true });
    const undo = app.getByRole("button", { name: /^Undo/ });
    await clickCell(app, 0, 3);
    await expect(undo).toBeEnabled();
    await record.click();
    await expect(record).toHaveAttribute("aria-pressed", "true");
    const heads = (await mock.calls("history_head")).length;
    const lists = (await mock.calls("pattern_list")).length;
    await mock.eval("m => m.holdReply('pattern_list')");
    try {
      await record.click();
      await expect.poll(async () => (await mock.calls("pattern_list")).length).toBeGreaterThan(lists);
      await expect.poll(async () => (await mock.view()).recording).toBe(false);
      if (restart) {
        // Queue the next take during the fence, before the Playlist can
        // request its own pattern list for the disarmed view.
        await record.click();
        await expect.poll(async () => (await mock.view()).recording, { timeout: 4000 }).toBe(true);
      } else {
        await expect(record).toHaveAttribute("aria-pressed", "false");
        await expect(record).toHaveAttribute("aria-busy", "false", { timeout: 4000 });
      }
      await expect(undo).toBeDisabled();
      expect(await mock.calls("history_head")).toHaveLength(heads);
    } finally { await mock.eval("m => m.releaseReply('pattern_list')"); }
    await app.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => r())));
    expect(await mock.calls("pattern_edit")).toHaveLength(0);
    if (restart) {
      expect((await mock.view()).recording).toBe(true);
      expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true, false, true]);
    } else {
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => (await mock.view()).pattern.cells["1"][3]).toBeNull();
      await expect.poll(async () => (await mock.calls("history_head")).length).toBe(heads + 1);
    }
  });
}

async function expectHintFits(app: Page, width: number) {
  const button = app.getByRole("button", { name: /^Undo/ });
  await expect(button).toBeEnabled();
  const right = await button.boundingBox();
  expect(right).not.toBeNull();
  const bounds = await app.getByLabel("Hint", { exact: true }).evaluate(el => {
    const text = Array.from(el.children).find(child => child.clientWidth > 1);
    if (!text) throw new Error("Missing gesture help");
    return { overflow: text.scrollWidth - text.clientWidth, right: text.getBoundingClientRect().right };
  });
  expect(bounds.overflow).toBeLessThanOrEqual(1);
  expect(bounds.right).toBeLessThan(right!.x);
  expect(right!.x + right!.width).toBeLessThanOrEqual(width);
}

test("the sampler's longest gesture help fits beside Undo by pointer and keyboard", async ({ app }) => {
  await clickCell(app, 0, 4);
  await app.getByRole("button", { name: "Edit the Kick sampler" }).click();
  const glide = app.getByRole("slider", { name: "Glide", exact: true });
  for (const [width, height] of [[1280, 800], [900, 560], [640, 400]]) {
    await app.setViewportSize({ width, height });
    await glide.hover();
    await expectHintFits(app, width);
    await app.mouse.move(0, 0);
    await glide.focus();
    await expectHintFits(app, width);
  }
});

test("rack gesture help fits while the preceding action remains visible at 640 px", async ({ app }) => {
  await resizeWorkspace(app, { width: 640, height: 400 });
  await clickCell(app, 0, 4);
  for (const name of ["Kick volume", "Kick pan"]) {
    await app.getByRole("slider", { name, exact: true }).hover();
    await expectHintFits(app, 640);
  }
});

test.describe("long rack labels", () => {
  const name = "Electric Piano Pad";
  test.use({ seed: { project: project([name]), files: soundsFor([name]) } });
  test("volume and pan help fit beside a long action at 900 and 640 px", async ({ app }) => {
    await clickCell(app, 0, 4);
    for (const [width, height] of [[900, 560], [640, 400]]) {
      await app.setViewportSize({ width, height });
      for (const control of ["volume", "pan"]) {
        await app.getByRole("slider", { name: name + " " + control, exact: true }).hover();
        await expectHintFits(app, width);
      }
    }
  });
});

for (const active of [false, true]) {
  test(`Record keeps its intent while Save settles outside the queue, active=${active}`, async ({ app, mock }) => {
    const record = app.getByRole("button", { name: "Record", exact: true });
    if (active) {
      await record.click();
      await expect(record).toHaveAttribute("aria-pressed", "true");
    }
    const lists = (await mock.calls("pattern_list")).length;
    await mock.eval("m => { m.queueDialog('/qa/settle.grooviq'); m.holdCommand('pattern_list'); }");
    try {
      await app.keyboard.press("ControlOrMeta+s");
      await expect.poll(async () => (await mock.calls("pattern_list")).length).toBeGreaterThan(lists);
      await record.click();
      await expect(record).toHaveAttribute("aria-pressed", String(!active));
      await expect(record).toHaveAttribute("aria-busy", "true");
      expect((await mock.calls("record_set")).length).toBe(Number(active));
    } finally { await mock.eval("m => m.releaseCommand('pattern_list')"); }
    await expect.poll(async () => (await mock.view()).path).toBe("/qa/settle.grooviq");
    await expect(record).toHaveAttribute("aria-busy", "false");
    await expect(record).toHaveAttribute("aria-pressed", String(!active));
    expect((await mock.view()).recording).toBe(!active);
    // Save itself disarms an existing take. A pending stop must not rearm it.
    expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true]);
  });
}

test("a Record press waiting for New cannot start in either project", async ({ app, mock }) => {
  const original = (await mock.view()).generation;
  const record = app.getByRole("button", { name: "Record", exact: true });
  const messages = app.getByRole("status", { name: "Messages" });
  const dismiss = messages.getByRole("button", { name: "Dismiss" });
  if (await dismiss.count()) await dismiss.first().click();
  await expect(messages).toBeEmpty();
  const lists = (await mock.calls("pattern_list")).length;
  await mock.eval("m => m.holdCommand('pattern_list')");
  try {
    await app.keyboard.press("ControlOrMeta+n");
    await expect.poll(async () => (await mock.calls("pattern_list")).length).toBeGreaterThan(lists);
    await record.click();
    await expect(record).toHaveAttribute("aria-pressed", "true");
  } finally { await mock.eval("m => m.releaseCommand('pattern_list')"); }
  await expect.poll(async () => (await mock.view()).generation).toBeGreaterThan(original);
  await expect(app.getByRole("slider", { name: "Kick volume", exact: true })).toHaveCount(0);
  await expect(record).toHaveAttribute("aria-busy", "false");
  await expect(record).toHaveAttribute("aria-pressed", "false");
  await expect(messages).toBeEmpty();
  expect(await mock.calls("record_set")).toHaveLength(0);
  expect((await mock.view()).recording).toBe(false);
});

test.describe("record during pattern selection", () => {
  const patterns = [beat.pattern, { ...beat.pattern, id: 2, name: "Bridge" }];
  test.use({ seed: { project: { ...beat, patterns, nextId: 3 }, files: soundsFor(["Kick"]) } });
  for (const active of [false, true]) {
    test(`Record keeps its intent through pattern selection, active=${active}`, async ({ app, mock }) => {
      const record = app.getByRole("button", { name: "Record", exact: true });
      if (active) {
        await record.click();
        await expect.poll(async () => (await mock.view()).recording).toBe(true);
      }
      const list = await openPatterns(app);
      // Select already has the bank, so the first native call is the settle edit.
      await mock.eval("m => { m.holdCommand('pattern_list'); m.holdCommand('pattern_edit'); }");
      try {
        await list.getByRole("button", { name: "Bridge", exact: true }).click();
        await expect.poll(async () => (await mock.calls("pattern_edit")).length).toBe(1);
        await record.click();
        await expect(record).toHaveAttribute("aria-pressed", String(!active));
        expect(await mock.calls("record_set")).toHaveLength(Number(active));
      } finally { await mock.eval("m => { m.releaseCommand('pattern_edit'); m.releaseCommand('pattern_list'); }"); }
      await expect.poll(() => mock.eval("m => m.view().pattern.id")).toBe(2);
      await expect(record).toHaveAttribute("aria-busy", "false");
      expect((await mock.view()).recording).toBe(!active);
      expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true]);
    });
  }
});

test("Record pressed during Save waits for the save and starts once", async ({ app, mock }) => {
  const record = app.getByRole("button", { name: "Record", exact: true });
  const button = app.getByRole("button", { name: /^Undo/ });
  await clickCell(app, 0, 0);
  await expect(button).toBeEnabled();
  const action = app.locator(".undo-action");
  const previous = await action.textContent();
  await pauseClock(app);
  await mock.eval("m => { m.queueDialog('/qa/take.grooviq'); m.holdCommand('project_save_as'); }");
  try {
    await app.keyboard.press("ControlOrMeta+s");
    await expect.poll(async () => (await mock.calls("project_save_as")).length).toBe(1);
    await expect(button).toBeDisabled();
    await record.click();
    await app.clock.runFor(250);
    expect(await mock.calls("record_set")).toHaveLength(0);
    expect(await action.textContent()).toBe(previous);
  } finally { await mock.eval("m => m.releaseCommand('project_save_as')"); }
  await expect.poll(async () => (await mock.view()).recording).toBe(true);
  expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true]);
  expect((await mock.view()).path).toBe("/qa/take.grooviq");
});

test("a step changes the visible action directly and a press on Undo never shows an adjustment", async ({ app }) => {
  const button = app.getByRole("button", { name: /^Undo/ });
  const action = app.locator(".undo-action");
  await clickCell(app, 0, 0);
  await expect(button).toBeEnabled();
  const previous = await action.textContent();
  const trace = await action.evaluateHandle(node => {
    const values = [node.textContent];
    const observer = new MutationObserver(() => {
      if (node.textContent !== values.at(-1)) values.push(node.textContent);
    });
    observer.observe(node, { childList: true, characterData: true, subtree: true });
    return { values, observer };
  });
  await pauseClock(app);
  await clickCell(app, 0, 2);
  await expect(button).toBeEnabled();
  const next = await action.textContent();
  expect(next).toBeTruthy();
  expect(next).not.toBe(previous);
  await button.hover();
  await app.mouse.down();
  try {
    const box = (await button.boundingBox())!;
    await app.mouse.move(box.x + 5, box.y + 5);
    await app.clock.runFor(250);
    await expect(button).toBeEnabled();
    expect(await trace.evaluate(({ values, observer }) => {
      observer.disconnect();
      return values;
    })).toEqual([previous, next]);
  } finally {
    await app.mouse.up();
    await trace.dispose();
  }
});

test("two Record presses during Save show each request and start a fresh take", async ({ app, mock }) => {
  const record = app.getByRole("button", { name: "Record", exact: true });
  await record.click();
  await expect.poll(async () => (await mock.view()).recording).toBe(true);
  const lists = (await mock.calls("pattern_list")).length;
  await mock.eval("m => { m.queueDialog('/qa/two.grooviq'); m.holdCommand('pattern_list'); }");
  try {
    await app.keyboard.press("ControlOrMeta+s");
    await expect.poll(async () => (await mock.calls("pattern_list")).length).toBeGreaterThan(lists);
    await record.click();
    await expect(record).toHaveAttribute("aria-pressed", "false");
    await record.click();
    await expect(record).toHaveAttribute("aria-pressed", "true");
    await expect(record).toHaveAttribute("aria-busy", "true");
    expect(await mock.calls("record_set")).toHaveLength(1);
  } finally { await mock.eval("m => m.releaseCommand('pattern_list')"); }
  await expect(record).toHaveAttribute("aria-busy", "false");
  expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true, true]);
  expect((await mock.view()).recording).toBe(true);
});

test("a refused Record press returns to the actual transport state", async ({ app, mock }) => {
  const record = app.getByRole("button", { name: "Record", exact: true });
  await mock.eval("m => { m.holdCommand('record_set'); m.refuseNext('record_set', 'Queue full'); }");
  try {
    await record.click();
    await expect(record).toHaveAttribute("aria-pressed", "true");
    await expect(record).toHaveAttribute("aria-busy", "true");
    expect((await mock.view()).recording).toBe(false);
  } finally { await mock.eval("m => m.releaseCommand('record_set')"); }
  await expect(record).toHaveAttribute("aria-busy", "false");
  await expect(record).toHaveAttribute("aria-pressed", "false");
  expect((await mock.view()).recording).toBe(false);
});

test("Record sends its command before the first App render after the press", async ({ app, mock }) => {
  const record = app.getByRole("button", { name: "Record", exact: true });
  const trace = await record.evaluateHandle(button => {
    const host = window as unknown as {
      __grooviqAppRender?: () => void;
      __grooviqMock: { calls: { cmd: string }[] };
    };
    const seen: boolean[] = [];
    button.addEventListener("click", () => {
      host.__grooviqAppRender = () => {
        seen.push(host.__grooviqMock.calls.some(call => call.cmd === "record_set"));
        delete host.__grooviqAppRender;
      };
    }, { capture: true, once: true });
    return seen;
  });
  await record.click();
  await expect.poll(async () => (await mock.view()).recording).toBe(true);
  await expect.poll(() => trace.evaluate(seen => seen.length)).toBe(1);
  expect(await trace.jsonValue()).toEqual([true]);
  await trace.dispose();
});
