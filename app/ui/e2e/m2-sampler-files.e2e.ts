import { test, expect, project, soundsFor } from "./fixture";

const beat = project(["Kick", "Missing Snare", "Hat"], { 2: [4] });
beat.channels[1].embedded = false;
const files = soundsFor(["Kick", "Hat", "Recovered"]);
test.use({ seed: { project: beat, files } });

test("missing sample preserves rack geometry and recovery stays inside its sampler", async ({ app, mock }, info) => {
  const rows = ["Kick", "Missing Snare", "Hat"].map((name) => app.getByRole("group", { name, exact: true }));
  const gridBefore = await app.locator('canvas[aria-label="Step grid"]').boundingBox();
  const solo = await Promise.all(rows.map((row, i) => row.getByRole("button", { name: `Solo ${beat.channels[i].name}`, exact: true }).boundingBox()));
  expect(solo.map((box) => box!.x)).toEqual([solo[0]!.x, solo[0]!.x, solo[0]!.x]);
  for (const control of ["volume", "pan"]) {
    const boxes = await Promise.all(rows.map((row, i) => row.getByRole("slider", { name: `${beat.channels[i].name} ${control}`, exact: true }).boundingBox()));
    expect(boxes[1]!.x).toBe(boxes[0]!.x);
    expect(boxes[2]!.x).toBe(boxes[0]!.x);
  }
  await app.getByRole("button", { name: "Edit the Missing Snare sampler" }).click();
  const editor = app.getByRole("dialog", { name: "Missing Snare sampler", exact: true });
  await editor.getByText("File details", { exact: true }).click();
  await expect(editor.locator(".sample-file-details")).toContainText("Missing Snare.wav");
  await mock.eval("(m) => m.queueDialog(null)");
  await editor.getByRole("button", { name: "Relink Missing Snare" }).click();
  await expect.poll(async () => (await mock.calls("plugin:dialog|open")).length).toBe(1);
  expect(await mock.calls("channel_set_sample")).toHaveLength(0);
  await mock.eval("(m) => m.queueDialog('/qa/sounds/Recovered.wav')");
  await editor.getByRole("button", { name: "Relink Missing Snare" }).click();
  await expect.poll(async () => (await mock.calls("channel_set_sample")).length).toBe(1);
  expect((await mock.calls("channel_set_sample"))[0].args).toMatchObject({ channel: 2, path: "/qa/sounds/Recovered.wav" });
  await expect(editor.locator(".sample-file-details")).toContainText("Recovered.wav");
  expect(await mock.eval("(m) => m.state.project.channels.map(c => c.sample)")).toEqual(["/qa/sounds/Kick.wav", "/qa/sounds/Recovered.wav", "/qa/sounds/Hat.wav"]);
  expect(await mock.eval("(m) => m.view().channels.map(c => c.sampleName)")).toEqual(["Kick.wav", "Recovered.wav", "Hat.wav"]);
  expect((await app.locator('canvas[aria-label="Step grid"]').boundingBox())!.x).toBe(gridBefore!.x);
  expect(await mock.eval("(m) => m.state.project.pattern.notes.map(n => ({ channel: n.channel, tick: n.tick }))")).toEqual([{ channel: 2, tick: 960 }]);
  await app.screenshot({ path: info.outputPath("sampler-files.png") });
});

test("double clicking a missing rack sound opens one picker and makes one replacement", async ({ app, mock }) => {
  await mock.eval("m => { m.queueDialog('/qa/sounds/Recovered.wav'); m.holdCommand('plugin:dialog|open'); }");
  try {
    await app.getByRole("button", { name: /^Missing Snare Missing sound/ }).dblclick();
    expect(await mock.calls("plugin:dialog|open")).toHaveLength(1);
  } finally { await mock.eval("m => m.releaseCommand('plugin:dialog|open')"); }
  await expect.poll(() => mock.eval("m => m.view().channels[1].sampleName")).toBe("Recovered.wav");
  expect(await mock.calls("channel_set_sample")).toHaveLength(1);
});

test("a removed channel cannot receive a late sound pick", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Edit the Missing Snare sampler" }).click();
  await mock.eval("m => { m.queueDialog('/qa/sounds/Recovered.wav'); m.holdCommand('plugin:dialog|open'); }");
  try {
    await app.getByRole("button", { name: "Relink Missing Snare" }).click();
    await expect.poll(() => mock.calls("plugin:dialog|open")).toHaveLength(1);
    const row = app.getByRole("button", { name: /^Missing Snare Missing sound/ });
    await row.press("Delete");
    await app.getByRole("dialog", { name: "Remove Missing Snare?" }).getByRole("button", { name: "Remove" }).click();
    await expect(row).toHaveCount(0);
  } finally { await mock.eval("m => m.releaseCommand('plugin:dialog|open')"); }
  await expect(app.getByRole("status", { name: "Messages" })).toContainText("Missing Snare was removed, so its sound wasn’t changed.");
  expect(await mock.calls("channel_set_sample")).toHaveLength(0);
});

test("late sampler picker cannot relink a replacement project", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Edit the Missing Snare sampler" }).click();
  await mock.eval("(m) => { m.queueDialog('/qa/sounds/Recovered.wav'); m.holdCommand('plugin:dialog|open'); }");
  await app.getByRole("button", { name: "Relink Missing Snare" }).click();
  await expect.poll(async () => (await mock.calls("plugin:dialog|open")).length).toBe(1);
  await app.keyboard.press("ControlOrMeta+n");
  await expect.poll(async () => (await mock.view()).channels.length).toBe(0);
  await mock.eval("(m) => m.drag(['/qa/sounds/Kick.wav', '/qa/sounds/Hat.wav'], true)");
  await expect.poll(async () => (await mock.view()).channels.length).toBe(2);
  const before = await mock.eval("(m) => m.state.project");
  await mock.eval("(m) => m.releaseCommand('plugin:dialog|open')");
  // Drain the dialog's promise and the project's serialized edit queue.
  await app.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  expect(await mock.calls("channel_set_sample")).toHaveLength(0);
  expect(await mock.eval("(m) => m.state.project")).toEqual(before);
});

test.describe("long logical filename", () => {
  const name = `${"Long sample name ".repeat(20)}.wav`;
  const longBeat = project(["Kick"]);
  longBeat.channels[0].sample = `/qa/sounds/${name}`;
  longBeat.channels[0].frames = 12345;
  test.use({ seed: { project: longBeat, files: { [`/qa/sounds/${name}`]: { kind: "sample" } } } });
  test("details expand by keyboard inside the plugin", async ({ app }, info) => {
    const rack = await app.locator('.channel-row').boundingBox();
    const opener = app.getByRole("button", { name: "Edit the Kick sampler" });
    await opener.focus();
    await app.keyboard.press("Enter");
    const editor = app.getByRole("dialog", { name: "Kick sampler", exact: true });
    const summary = editor.locator("summary");
    for (let i = 0; i < 80 && !(await summary.evaluate(el => el === document.activeElement)); i++) await app.keyboard.press("Tab");
    await expect(summary).toBeFocused();
    await app.keyboard.press("Enter");
    await expect(editor.locator("dd").first()).toHaveText(name);
    await expect(editor.locator("dd").last()).toHaveText("12,345 frames");
    const fit = await editor.locator(".sample-file-details").evaluate((el) => ({ width: el.clientWidth, scroll: el.scrollWidth }));
    expect(fit.scroll).toBeLessThanOrEqual(fit.width);
    expect(await app.locator('.channel-row').boundingBox()).toEqual(rack);
    // Device windows reserve Space for transport; Enter activates the disclosure.
    await app.keyboard.press("Space");
    await expect(app.getByRole("button", { name: "Play", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(editor.locator(".sample-file-details")).toHaveAttribute("open", "");
    await app.keyboard.press("Space");
    await expect(app.getByRole("button", { name: "Play", exact: true })).toHaveAttribute("aria-pressed", "false");
    await app.keyboard.press("Enter");
    await expect(editor.locator(".sample-file-details")).not.toHaveAttribute("open", "");
    await app.keyboard.press("Enter");
    await expect(editor.locator("dd").first()).toBeVisible();
    await app.screenshot({ path: info.outputPath("long-file.png") });
    await app.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await expect(opener).toBeFocused();
  });
});

for (const repeats of [15, 20]) {
  test.describe(`long missing reference (${repeats} repeats)`, () => {
    const name = `${"Long sample name ".repeat(repeats)}.wav`;
    const missing = project(["Kick"]);
    missing.channels[0].sample = `/qa/sounds/${name}`;
    missing.channels[0].embedded = false;
    test.use({ seed: { project: missing, files } });
    test("expanded details preserve the entire recovery action", async ({ app, mock }, info) => {
      await app.setViewportSize({ width: 900, height: 560 });
      await app.getByRole("button", { name: "Edit the Kick sampler" }).click();
      const editor = app.getByRole("dialog", { name: "Kick sampler", exact: true });
      await editor.locator("summary").click();
      const recovery = editor.getByRole("button", { name: "Relink Kick", exact: true });
      const fit = await recovery.evaluate(el => {
        const b = el.getBoundingClientRect();
        const wave = el.closest(".sample-wave")!.getBoundingClientRect();
        const window = el.closest('[role="dialog"]')!.getBoundingClientRect();
        return { top: b.top, bottom: b.bottom, waveTop: wave.top, waveBottom: wave.bottom,
          waveHeight: wave.height, windowBottom: window.bottom,
          hittable: [b.top + 1, b.bottom - 1].every(y => {
            const hit = document.elementFromPoint(b.x + b.width / 2, y);
            return hit === el || (hit !== null && el.contains(hit));
          }) };
      });
      expect(fit.waveHeight).toBeGreaterThan(0);
      expect(fit.top).toBeGreaterThanOrEqual(fit.waveTop);
      expect(fit.bottom).toBeLessThanOrEqual(fit.waveBottom);
      expect(fit.bottom).toBeLessThanOrEqual(fit.windowBottom);
      expect(fit.hittable).toBe(true);
      await app.screenshot({ path: info.outputPath("long-missing-visible-recovery.png") });
      await mock.eval("m => m.queueDialog('/qa/sounds/Recovered.wav')");
      await recovery.click();
      await expect.poll(() => mock.eval("m => m.state.project.channels[0].sample")).toBe("/qa/sounds/Recovered.wav");
      await expect(editor.locator("dd").first()).toHaveText("Recovered.wav");
      await app.screenshot({ path: info.outputPath("long-missing-recovered.png") });
    });
  });
}

test.describe("file provenance", () => {
  const provenance = project(["Reference", "Corrupt", "Numbered"]);
  provenance.channels[0].sample = "samples/27-1-kick.wav";
  provenance.channels[0].embedded = false;
  provenance.channels[1].decodeFailed = true;
  provenance.channels[2].sample = "/qa/sounds/12-kick.wav";
  test.use({ seed: { project: provenance, files } });
  test("distinguishes stored references from known files and refreshes after relink", async ({ app, mock }) => {
    for (const name of ["Reference", "Corrupt", "Numbered"]) {
      await app.getByRole("button", { name: `Edit the ${name} sampler`, exact: true }).click();
      const editor = app.getByRole("dialog", { name: `${name} sampler`, exact: true });
      await editor.locator("summary").click();
      const details = editor.locator(".sample-file-details");
      if (name === "Reference") {
        await expect(details).toContainText("Filename unavailable");
        await expect(details).toContainText("samples/27-1-kick.wav");
        await mock.eval("m => m.queueDialog('/qa/sounds/Recovered.wav')");
        await editor.getByRole("button", { name: "Relink Reference", exact: true }).click();
        await expect(details.locator("dd").first()).toHaveText("Recovered.wav");
        await expect(details).not.toContainText("samples/27-1-kick.wav");
      } else if (name === "Corrupt") {
        await expect(details.locator("dd").first()).toHaveText("Corrupt.wav");
        await expect(details).toContainText("Missing");
        await expect(details).not.toContainText("Filename unavailable");
        await expect(details).not.toContainText("frames");
      } else {
        await expect(details.locator("dd").first()).toHaveText("12-kick.wav");
        await expect(details).toContainText("Loaded");
      }
      await editor.getByRole("button", { name: `Close the ${name} sampler`, exact: true }).click();
    }
  });
});
