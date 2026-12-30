import { readFileSync } from "node:fs";
import { PROD_URL } from "./ports";
import type { Page } from "@playwright/test";
import { expect, generatedWav, project, soundsFor, test, workspaceReady } from "./fixture";
import { openPatterns } from "./patternHelpers";
import { choosePickerOption } from "./listPickerHelpers";

const names = ["Kick", "Snare", "Hat", "Clap", "Bass"];
test.use({ seed: { project: project(names, { 1: [0, 6, 8, 11], 2: [4, 12], 3: [2, 6, 10, 14] }), files: soundsFor(names) } });

const field = (page: Page) => page.getByRole("combobox", { name: "Find anything" });
const key = async (page: Page) => page.keyboard.press(await page.evaluate(() => /^Mac/.test(navigator.platform) ? "Meta+k" : "Control+k"));
async function find(page: Page, query = "") {
  await key(page);
  await expect(field(page)).toBeFocused();
  if (query) await field(page).fill(query);
}

test("Escape leaves the narrow browser and its waiting sound in place, even during first load", async ({ startupPage: app }) => {
  const { app: { security: { csp } } } = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const policy = Object.entries(csp).map(([name, value]) => `${name} ${value}`).join("; ");
  await app.route(PROD_URL + "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": policy } });
  });
  const response = await app.goto(PROD_URL + "/");
  expect(response?.headers()["content-security-policy"]).toBe(policy);
  await workspaceReady(app);
  await app.setViewportSize({ width: 640, height: 400 });
  await app.getByRole("button", { name: "Sounds", exact: true }).click();
  await app.evaluate(() => {
    const shell = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    shell.invoke = async (cmd, args) => {
      if (cmd === "library_folders") return { ticket: "0", restoring: false, notice: null, folders: [
        { id: 1, revision: "1", status: "ready", sounds: 1, name: "Kit", limits: [], unreadable: 0 },
      ] };
      if (cmd === "library_search") return { revision: "1", next: null, hits: [{ id: "1".repeat(32), name: "Bell", folder: "" }] };
      if (cmd === "library_describe") return { kind: "audio", seconds: 1, peaks: [1] };
      if (cmd === "library_preview") return;
      return invoke(cmd, args);
    };
  });
  await app.getByRole("button", { name: "Add folder" }).click();
  await app.getByRole("option", { name: /Bell/ }).click();
  const search = app.getByRole("textbox", { name: "Search sounds" });
  await search.focus();
  const chunk = /\/FindSheet-.*\.js$/;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await app.route(chunk, async route => { await gate; await route.continue(); });
  const requested = app.waitForRequest(chunk);
  await key(app);
  await requested;
  await app.keyboard.press("Escape");
  const loaded = app.waitForResponse(chunk);
  release();
  await (await loaded).finished();
  await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(field(app)).toBeHidden();
  await expect(search).toBeFocused();
  await find(app);
  await app.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await app.getByRole("button", { name: "Find anything" }).click();
  await expect(field(app)).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(app.getByRole("group", { name: "Waiting sound" })).toBeVisible();
});

test("Rename, a held pointer and a modal keep control of the keyboard", async ({ app }) => {
  // A cold import could finish after the negative assertions below.
  await find(app);
  await app.keyboard.press("Escape");
  const list = await openPatterns(app);
  await list.getByRole("button", { name: /^Rename/ }).first().click();
  const draft = list.getByRole("textbox");
  await draft.fill("Keep this");
  await key(app);
  await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("Keep this");
  await key(app);
  await expect(app.getByRole("status", { name: "Messages" }).getByText(/pattern name/i)).toHaveCount(1);
  await draft.press("Escape");
  await app.keyboard.press("Escape");
  const knob = app.getByRole("slider", { name: "Kick volume" });
  await knob.hover();
  await app.mouse.down();
  await key(app);
  await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await app.mouse.up();
  await expect(field(app)).toBeHidden();
  await app.getByRole("button", { name: /^Kick / }).first().press("Delete");
  await expect(app.getByRole("dialog")).toBeVisible();
  await key(app);
  await expect(field(app)).toBeHidden();
  await expect(app.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
});

test("Space types, arrows choose, and Enter calls the current control", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Find anything" }).click();
  const box = field(app);
  await expect(box).toBeFocused();
  await box.press("Space");
  await expect(box).toHaveValue(" ");
  await box.fill("a");
  for (let i = 0; i < 17; i++) await box.press("ArrowDown");
  const marked = app.getByRole("dialog").getByRole("option").nth(17);
  await expect(marked).toBeInViewport();
  expect(await box.getAttribute("aria-activedescendant")).toBe(await marked.getAttribute("id"));
  await box.fill("bpm");
  await box.press("Enter");
  const tempo = app.getByLabel("BPM", { exact: true });
  await expect(tempo).toBeFocused();
  await tempo.fill("135");
  await find(app, "rename pattern");
  await expect.poll(async () => (await mock.view()).bpm).toBe(135);
  await box.press("Enter");
  await expect(app.getByRole("textbox", { name: "Pattern name" })).toBeFocused();
  await app.keyboard.press("Escape");
  await app.keyboard.press("Escape");
  await find(app, "synth bass");
  await box.press("Enter");
  await expect.poll(async () => (await mock.view()).channels.at(-1)?.preset).toBe("Sub Bass");
  await expect(app.getByRole("region", { name: "Piano roll", exact: true })).toBeVisible();
  await find(app);
  await box.press("ArrowDown");
  await box.press("Enter");
  await expect(app.getByRole("menuitem", { name: "Init" })).toBeFocused();
});

test("a disabled action stays put and Undo reverses exactly one selected-channel edit", async ({ app, mock }) => {
  await find(app, "undo");
  const box = field(app);
  await expect(app.getByRole("option", { name: /Undo/ })).toHaveAttribute("aria-disabled", "true");
  await box.press("Enter");
  await expect(box).toBeFocused();
  await box.fill("mute kick");
  await box.press("Enter");
  await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(true);
  await expect(app.locator(".undo-button")).toHaveAttribute("aria-disabled", "false");
  await find(app, "undo");
  await box.press("Enter");
  await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(false);
});

test("Show where preserves the open view and leaves the target clickable", async ({ app, mock }) => {
  await app.emulateMedia({ reducedMotion: "reduce" });
  const notes = app.getByRole("region", { name: "Piano roll", exact: true });
  await find(app, "piano roll");
  await field(app).press("Shift+Enter");
  await expect(app.locator(".notes-button.find-ring")).toBeVisible();
  await expect(notes).toBeHidden();
  await app.keyboard.press("F7");
  await expect(notes).toBeVisible();
  for (const query of ["mixer", "playlist", "piano roll"]) {
    await find(app, query);
    await field(app).press("Shift+Enter");
    await expect(field(app)).toBeHidden();
    await expect(notes).toBeVisible();
  }
  await find(app, "mute");
  await app.getByRole("button", { name: "Show where Mute Kick is" }).click();
  const mute = app.getByRole("button", { name: "Mute Kick" });
  await expect(mute).toHaveClass(/find-ring/);
  expect((await mock.view()).channels[0].mute).toBe(false);
  await mute.click();
  await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(true);
  await expect(mute).not.toHaveClass(/find-ring/);
});

test("the top bar and all seven suggestions fit in each look", async ({ app }, info) => {
  await app.evaluate(() => document.fonts.ready.then(() => true));
  for (const theme of ["riso", "slate-system", "taste", "luminous", "industrial", "console"]) {
    await app.evaluate(id => { document.documentElement.dataset.theme = id; }, theme);
    for (const [width, height] of [[1280, 800], [900, 560], [640, 400]]) {
      await app.setViewportSize({ width, height });
      const bar = app.getByRole("banner");
      await expect.poll(() => bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await app.getByRole("button", { name: "Find anything" }).click();
      await expect(field(app)).toBeFocused();
      const options = app.getByRole("dialog").getByRole("option");
      await expect(options).toHaveCount(7);
      await expect(options.last()).toBeInViewport({ ratio: 0.99 });
      if ((theme === "riso" || theme === "slate-system") && width !== 900) {
        await app.screenshot({ path: info.outputPath(`${theme}-${width}.png`), scale: "css" });
        await field(app).fill("play mode");
        await expect(options.first()).toBeVisible();
        await app.screenshot({ path: info.outputPath(`${theme}-${width}-modes.png`), scale: "css" });
      }
      await app.keyboard.press("Escape");
      await expect(field(app)).toBeHidden();
    }
  }
});

test.describe("Find during a clip edit", () => {
  const song = project(["Kick"], {}, { nextId: 7, arrangement: {
    tracks: [{ id: 2, name: "Drums", color: 1, mute: false }],
    clips: [
      { id: 3, track: 2, name: "Sweep", startTick: 0, muted: false, content: {
        type: "automation", target: { type: "channelPan", channel: 1 }, priority: 7, offsetTick: 0,
        lengthTicks: 3840, points: [{ tick: 0, value: 0, mode: "linear" }] } },
      { id: 4, track: 2, name: "Break", startTick: 3840, muted: false, content: {
        type: "audio", asset: 5, sourceStart: 0, sourceEnd: 8000, gain: 1, fadeIn: 0, fadeOut: 0, reverse: false } },
    ],
    audioAssets: [{ id: 5, sourceRate: 8000, sourceFrames: 8000, sample: { path: "break.wav", file: "samples/break.wav" },
      originalTempo: null, originalKey: null }],
    loopRegion: null,
  }, arrangementMedia: { 5: generatedWav({ rate: 8000, samples: Array<number>(8000).fill(0) }) } });
  test.use({ seed: { project: song, files: soundsFor(["Kick"]) } });

  test("an automation draft survives both ways of opening Find until cancelled", async ({ app }) => {
    await choosePickerOption(app, "Selected playlist clip", "Sweep · Track 1 · 0 ticks");
    const target = app.getByRole("combobox", { name: "Automation target" });
    await expect(target).toBeEnabled();
    await target.focus();
    await target.selectOption("1:channelVolume");
    const messages = app.getByRole("status", { name: "Messages" });
    await key(app);
    await expect(messages).toContainText(/apply or cancel/i);
    await expect(target).toHaveValue("1:channelVolume");
    await app.getByRole("button", { name: "Find anything" }).click();
    await expect(target).toBeFocused();
    await expect(target).toHaveValue("1:channelVolume");
    await target.press("Escape");
    await expect(target).toHaveValue("1:channelPan");
    await target.selectOption("1:channelVolume");
    await target.selectOption("1:channelPan");
    await find(app);
  });

  test("opening Find commits the last held gain adjustment", async ({ app, mock }) => {
    await find(app);
    await app.keyboard.press("Escape");
    await choosePickerOption(app, "Selected playlist clip", "Break · Track 1 · 3840 ticks");
    const gain = app.getByRole("slider", { name: "Gain", exact: true });
    await gain.focus();
    const modifier = await app.evaluate(() => /^Mac/.test(navigator.platform) ? "Meta" : "Control");
    await app.keyboard.down("ArrowRight");
    try {
      await expect(gain).toHaveValue("1.01");
      expect(await mock.calls("arrangement_edit")).toHaveLength(0);
      // Releasing Meta itself finishes adjustments. Keep it down until the field takes focus.
      await app.keyboard.down(modifier);
      await app.keyboard.press("k");
      await expect(field(app)).toBeFocused();
    } finally {
      await app.keyboard.up(modifier);
      await app.keyboard.up("ArrowRight");
    }
    await app.keyboard.press("Escape");
    await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(1);
    await expect(gain).toHaveAttribute("aria-valuetext", "1.01");
  });
});

test("run and reveal return focus if the command has no focus destination", async ({ app }) => {
  const origin = app.getByRole("button", { name: "Stop", exact: true });
  for (const press of ["Enter", "Shift+Enter"]) {
    await origin.focus();
    await find(app, "mute");
    await field(app).press(press);
    await expect(field(app)).toBeHidden();
    expect.soft(await origin.evaluate(el => el === document.activeElement), press).toBe(true);
  }
});

test("holding Enter on Add a synth cannot choose a preset", async ({ app, mock }) => {
  await find(app, "add a synth");
  const preset = app.getByRole("menuitem", { name: "Init" });
  await app.keyboard.down("Enter");
  try {
    await expect(preset).toBeFocused();
    await app.keyboard.down("Enter");
    await app.keyboard.down("Enter");
  } finally { await app.keyboard.up("Enter"); }
  await expect(preset).toBeFocused();
  expect((await mock.view()).channels).toHaveLength(names.length);
  await app.keyboard.press("Enter");
  await expect.poll(async () => (await mock.view()).channels.length).toBe(names.length + 1);
});

test("Undo finds the tempo edit saved as Find takes focus", async ({ app, mock }) => {
  const tempo = app.getByLabel("BPM", { exact: true });
  await tempo.fill("135");
  await find(app);
  await expect.poll(async () => (await mock.view()).bpm).toBe(135);
  await expect(app.locator(".undo-button")).toHaveAttribute("aria-disabled", "false");
  await field(app).fill("undo");
  await field(app).press("Enter");
  await expect.poll(async () => (await mock.view()).bpm).toBe(120);
});

test("a late tempo change refreshes a stale Undo row before it can run", async ({ app, mock }) => {
  await mock.eval("m => m.holdCommand('project_edit')");
  const undo = app.getByRole("option", { name: /Undo/ });
  try {
    await app.getByLabel("BPM", { exact: true }).fill("135");
    await find(app, "undo");
    await expect(undo).toHaveAttribute("aria-disabled", "true");
    await expect(undo).toContainText(/wait/i);
  } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
  await expect(app.locator(".undo-button")).toHaveAttribute("aria-disabled", "false");
  await field(app).press("Enter");
  await expect(undo).toHaveAttribute("aria-disabled", "false");
  expect((await mock.view()).bpm).toBe(135);
  await field(app).press("Enter");
  await expect.poll(async () => (await mock.view()).bpm).toBe(120);
});

test("Export returns to the control that opened Find", async ({ app }) => {
  const origin = app.getByRole("button", { name: "Stop", exact: true });
  await origin.focus();
  await find(app, "wav");
  await field(app).press("Enter");
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  await expect(dialog).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(origin).toBeFocused();
});

test("when recording stops, a stale Stop command cannot start it again", async ({ app, mock }) => {
  const record = app.locator(".transport-btn.record");
  await record.click();
  await expect(record).toHaveAttribute("aria-busy", "false");
  await find(app, "record");
  const row = app.getByRole("option", { name: /record/i }).first();
  await expect(row).toHaveAttribute("aria-disabled", "false");
  await expect(row).toContainText(/stop/i);
  await mock.eval("m => m.recordingStopsItself(1)");
  await expect(record).toHaveAttribute("aria-pressed", "false");
  await field(app).press("Enter");
  await expect(field(app)).toBeFocused();
  await expect(row).toHaveAttribute("aria-disabled", "false");
  await expect(row).not.toContainText(/stop/i);
  expect(await mock.calls("record_set")).toHaveLength(1);
  await expect(app.getByRole("dialog").getByRole("status")).toContainText("Record");
});

test("clicking a result from the page body gives focus to its control", async ({ app }) => {
  await app.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  expect(await app.evaluate(() => document.activeElement === document.body)).toBe(true);
  await app.getByRole("button", { name: "Find anything" }).click();
  await field(app).fill("mute kick");
  await app.getByRole("option", { name: /Mute Kick/ }).click();
  await expect(app.getByRole("button", { name: "Mute Kick" })).toBeFocused();
});

test("choosing an already open Mixer stays in the Mixer", async ({ app }) => {
  await app.keyboard.press("F9");
  const mixer = app.getByRole("region", { name: "Mixer", exact: true });
  await expect(mixer).toBeVisible();
  await find(app, "mixer");
  await field(app).press("Enter");
  await expect(field(app)).toBeHidden();
  await expect(mixer).toBeFocused();
});
