import { clickCell, expect, project, soundsFor, test } from "./fixture";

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
  await volume.focus();
  await mock.eval("m => m.holdCommand('project_edit')");
  try {
    await app.keyboard.down("ArrowUp");
    await expect(button).toBeDisabled();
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
  await expect.poll(async () => (await mock.calls("history_head")).length).toBe(before + 1);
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
  await mock.eval("m => m.holdReply('pattern_edit')");
  try {
    await record.click();
    await expect.poll(async () => (await mock.calls("pattern_edit")).length).toBe(1);
    await record.click();
    await stop.click();
    await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(false);
    await play.click();
    await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(true);
    expect((await mock.calls("record_set")).map(c => c.args.on)).toEqual([true, false]);
  } finally { await mock.eval("m => m.releaseReply('pattern_edit')"); }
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
        await expect(record).toHaveAttribute("aria-pressed", "false", { timeout: 4000 });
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

test("the sampler's longest gesture help fits beside Undo by pointer and keyboard", async ({ app }) => {
  await clickCell(app, 0, 4);
  const undo = app.getByRole("button", { name: /^Undo/ });
  await expect(undo).toBeEnabled();
  await app.getByRole("button", { name: "Edit the Kick sampler" }).click();
  const glide = app.getByRole("slider", { name: "Glide", exact: true });
  const hint = app.getByLabel("Hint", { exact: true });
  for (const [width, height] of [[1280, 800], [900, 560], [640, 400]]) {
    await app.setViewportSize({ width, height });
    for (const input of ["pointer", "keyboard"]) {
      if (input === "pointer") await glide.hover();
      else {
        await app.mouse.move(0, 0);
        await glide.focus();
      }
      const right = await undo.boundingBox();
      expect(right).not.toBeNull();
      const bounds = await hint.evaluate(el => {
        const text = Array.from(el.children).find(child => child.clientWidth > 1);
        if (!text) throw new Error("Missing gesture help");
        return { overflow: text.scrollWidth - text.clientWidth, right: text.getBoundingClientRect().right };
      });
      expect(bounds.overflow).toBeLessThanOrEqual(1);
      expect(bounds.right).toBeLessThan(right!.x);
      expect(right!.x + right!.width).toBeLessThanOrEqual(width);
    }
  }
});
