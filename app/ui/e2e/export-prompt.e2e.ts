import { expect, project, test } from "./fixture";

test.use({ seed: { project: project(["Kick"], { 1: [0] }), exportMs: 100 } });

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
