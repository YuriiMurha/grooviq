import { expect, project, test } from "./fixture";
import { observeNativeChange } from "./patternHelpers";

test.use({ seed: { project: project(["Kick"], { 1: [0] }, { arrangement: {
  tracks: [{ id: 1, name: "Beat", color: 0, mute: false }], audioAssets: [], loopRegion: null,
  clips: [{ id: 1, track: 1, name: "Kick", startTick: 0, muted: false,
    content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 3840 } }],
} }), exportMs: 100 } });

test("prompt failure surfaces, cancellation stays quiet, and retry retains options", async ({ app, mock }) => {
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  await dialog.getByLabel("32-bit float", { exact: true }).check();
  await dialog.getByLabel("96 kHz", { exact: true }).check();
  await dialog.getByRole("spinbutton", { name: "Loops" }).fill("3");
  await mock.eval("(m) => m.refuseNext('plugin:dialog|save', 'File prompt unavailable: permission denied')");
  await dialog.getByRole("button", { name: "Export…" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("File prompt unavailable: permission denied");
  expect(await mock.calls("project_export")).toHaveLength(0);
  await mock.eval("(m) => m.queueDialog(null)");
  await dialog.getByRole("button", { name: "Export…" }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  expect(await mock.calls("project_export")).toHaveLength(0);
  expect(await mock.eval("(m) => [...m.files.keys()].filter(p => p.startsWith('/qa/out/'))")).toEqual([]);
  await expect(dialog.getByLabel("32-bit float", { exact: true })).toBeChecked();
  await expect(dialog.getByLabel("96 kHz", { exact: true })).toBeChecked();
  await expect(dialog.getByRole("spinbutton", { name: "Loops" })).toHaveValue("3");
  await mock.eval("(m) => m.queueDialog('/qa/out/retry.wav')");
  await dialog.getByRole("button", { name: "Export…" }).click();
  await expect(dialog.getByRole("button", { name: "Done", exact: true })).toBeVisible();
  expect((await mock.calls("project_export"))[0].args).toEqual({ path: "/qa/out/retry.wav", options: { sampleRate: 96000, format: "float32", loops: 3 } });
  expect(await mock.eval("(m) => m.file('/qa/out/retry.wav')")).toMatchObject({ kind: "sample" });
});

test("cancelling after a failed refresh restores the chosen target and lets the next export finish", async ({ app, mock }) => {
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  const start = dialog.getByRole("button", { name: "Export…" });
  await dialog.getByRole("spinbutton", { name: "Loops" }).fill("4");
  await mock.eval("m => { m.queueDialog(null); m.holdCommand('plugin:dialog|save'); }");
  await start.click();
  await expect.poll(() => mock.calls("plugin:dialog|save")).toHaveLength(1);
  await mock.eval("m => m.refuseNext('arrangement_view', 'Cannot read playback mode')");
  await observeNativeChange(mock);
  await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
  await mock.eval("m => m.releaseCommand('plugin:dialog|save')");
  await expect(start).toBeEnabled();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByRole("spinbutton", { name: "Loops" })).toHaveValue("4");
  expect(await mock.calls("project_export")).toHaveLength(0);

  await mock.eval("m => m.queueDialog('/qa/out/after-cancel.wav')");
  await start.click();
  await expect(dialog.getByRole("button", { name: "Done" })).toBeVisible();
  expect((await mock.calls("project_export")).map(call => call.args)).toEqual([
    { path: "/qa/out/after-cancel.wav", options: { sampleRate: 48000, format: "pcm24", loops: 4 } },
  ]);
});

test("closing a held prompt cannot export into the reopened dialog", async ({ app, mock }) => {
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  await mock.eval("(m) => { m.queueDialog('/qa/out/stale.wav'); m.holdCommand('plugin:dialog|save'); }");
  await dialog.getByRole("button", { name: "Export…" }).click();
  await expect.poll(() => mock.calls("plugin:dialog|save")).toHaveLength(1);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await app.keyboard.press("ControlOrMeta+r");
  await expect(dialog.getByRole("button", { name: "Export…" })).toBeVisible();
  await mock.eval("(m) => m.releaseCommand('plugin:dialog|save')");
  // A subsequent successful prompt/export is a barrier past the old prompt's continuation.
  await mock.eval("(m) => m.queueDialog('/qa/out/fresh.wav')");
  await dialog.getByRole("button", { name: "Export…" }).click();
  await expect(dialog.getByRole("button", { name: "Done", exact: true })).toBeVisible();
  expect((await mock.calls("project_export")).map(c => c.args.path)).toEqual(["/qa/out/fresh.wav"]);
  expect(await mock.eval("(m) => m.file('/qa/out/stale.wav')")).toBeNull();
});

test("a recorded note during the file prompt still exports the chosen pattern", async ({ app, mock }) => {
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  await mock.eval("m => { m.queueDialog('/qa/out/take.wav'); m.holdCommand('plugin:dialog|save'); }");
  await dialog.getByRole("button", { name: "Export…" }).click();
  await expect.poll(() => mock.calls("plugin:dialog|save")).toHaveLength(1);
  const reads = (await mock.calls("pattern_notes")).length;
  await mock.eval("m => m.addNote({ channel: 1, tick: 480, key: 60, length: 240, velocity: 0.8 })");
  // Wait for the rack to adopt the changed view before accepting the file.
  await expect.poll(async () => (await mock.calls("pattern_notes")).length).toBeGreaterThan(reads);
  await mock.eval("m => m.releaseCommand('plugin:dialog|save')");
  await expect(dialog.getByRole("button", { name: "Done" })).toBeVisible();
  expect((await mock.calls("project_export")).map((call) => call.args.path)).toEqual(["/qa/out/take.wav"]);
  expect(await mock.eval("m => m.file('/qa/out/take.wav')")).toMatchObject({ kind: "sample" });
});

test.describe("empty Playlist in Song mode", () => {
  test.use({ seed: { project: project(["Kick"], { 1: [0] }) } });

  test("Show Playlist leaves export and focuses the timeline without opening a file picker", async ({ app, mock }) => {
    await mock.eval("m => { m.state.project.playMode = 'song'; }");
    await app.keyboard.press("F9");
    await app.keyboard.press("ControlOrMeta+r");
    const dialog = app.getByRole("dialog", { name: "Export WAV" });
    await dialog.getByRole("button", { name: "Show Playlist" }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(app.getByRole("group", { name: "Playlist seek ruler" })).toBeFocused();
    expect(await mock.calls("plugin:dialog|save")).toHaveLength(0);
    expect(await mock.calls("project_export")).toHaveLength(0);
  });

  test("a pattern alone cannot be exported as a whole song", async ({ app, mock }) => {
    await app.keyboard.press("ControlOrMeta+r");
    const dialog = app.getByRole("dialog", { name: "Export WAV" });
    const start = dialog.getByRole("button", { name: "Export…" });
    await expect(start).toBeEnabled();
    await mock.eval("m => { m.state.project.playMode = 'song'; }");
    await start.press("Enter");
    await expect(start).toBeDisabled();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await app.keyboard.press("Enter");
    await dialog.getByRole("button", { name: "Close" }).click();
    expect(await mock.calls("plugin:dialog|save")).toHaveLength(0);
    expect(await mock.calls("project_export")).toHaveLength(0);
  });
});

test("a playback mode change during the file prompt requires a fresh export decision", async ({ app, mock }) => {
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  const start = dialog.getByRole("button", { name: "Export…" });
  const repeats = dialog.getByRole("spinbutton");
  await repeats.fill("5");
  await mock.eval("m => { m.queueDialog('/qa/out/old.wav'); m.holdCommand('plugin:dialog|save'); }");
  await start.press("Enter");
  await expect.poll(() => mock.calls("plugin:dialog|save")).toHaveLength(1);
  const reply = await app.evaluate(async () => {
    const { invoke } = (window as unknown as { __TAURI_INTERNALS__: {
      invoke: (cmd: string, args: object) => Promise<{ generation: number; revision: number; status: string }>;
    } }).__TAURI_INTERNALS__;
    const { generation, revision } = await invoke("arrangement_view", { offset: 0, limit: 1 });
    return invoke("arrangement_mode", { generation, revision, mode: "song" });
  });
  expect(reply.status).toBe("applied");
  // Recording refreshes the underlying dialog before the save prompt answers.
  await mock.eval("m => m.addNote({ channel: 1, tick: 480, key: 60, length: 240, velocity: 0.8 })");
  await expect(repeats).toHaveCount(0);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await mock.eval("m => m.releaseCommand('plugin:dialog|save')");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(repeats).toHaveCount(0);
  expect(await mock.calls("project_export")).toHaveLength(0);
  expect(await mock.eval("m => m.file('/qa/out/old.wav')")).toBeNull();

  await mock.eval("m => m.queueDialog('/qa/out/song.wav')");
  await start.press("Enter");
  await expect(dialog.getByRole("button", { name: "Done" })).toBeVisible();
  expect((await mock.calls("project_export")).map((call) => call.args)).toEqual([
    { path: "/qa/out/song.wav", options: { sampleRate: 48000, format: "pcm24", loops: 1 } },
  ]);
});

test("a newer target overtaking the final check explains why no file was written", async ({ app, mock }) => {
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  const loops = dialog.getByRole("spinbutton", { name: "Loops" });
  await expect(loops).toBeVisible();
  await mock.eval("m => { m.queueDialog('/qa/out/overtaken.wav'); m.holdCommand('plugin:dialog|save'); }");
  await dialog.getByRole("button", { name: "Export…" }).click();
  await expect.poll(() => mock.calls("plugin:dialog|save")).toHaveLength(1);

  // Hold just the check returning from the picker. Let a later refresh get through.
  const check = await app.evaluateHandle(() => {
    const shell = (window as unknown as { __TAURI_INTERNALS__: {
      invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
    } }).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const state = { held: false, release };
    shell.invoke = async (command, args) => {
      if (command !== "arrangement_view") return invoke(command, args);
      shell.invoke = invoke;
      const reply = await invoke(command, args);
      state.held = true;
      await gate;
      return reply;
    };
    return state;
  });
  try {
    await mock.eval("m => m.releaseCommand('plugin:dialog|save')");
    await expect.poll(() => check.evaluate(state => state.held)).toBe(true);
    await mock.eval("m => { m.state.project.playMode = 'song'; }");
    await observeNativeChange(mock);
    await expect(loops).toHaveCount(0);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  } finally {
    await check.evaluate(state => state.release());
    await check.dispose();
  }
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(loops).toHaveCount(0);
  expect(await mock.calls("project_export")).toHaveLength(0);
  expect(await mock.eval("m => m.file('/qa/out/overtaken.wav')")).toBeNull();
});

test("an unreadable playback mode blocks export until retry", async ({ app, mock }) => {
  await mock.eval("m => m.refuseNext('arrangement_view', 'Cannot read playback mode')");
  await app.keyboard.press("ControlOrMeta+r");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByRole("spinbutton")).toHaveCount(0);
  expect(await mock.calls("plugin:dialog|save")).toHaveLength(0);
  await dialog.getByRole("button", { name: "Try again" }).press("Enter");
  await expect(dialog.getByRole("spinbutton")).toBeVisible();
  expect(await mock.calls("project_export")).toHaveLength(0);
});
