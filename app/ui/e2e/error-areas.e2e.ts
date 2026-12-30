import type { Page } from "@playwright/test";
import { expect, project, soundsFor, test, workspaceReady, type Mock } from "./fixture";

const scene = project(["Kick", "Rim"], { 1: [0] });
scene.channels[0].frames = 48000;
scene.channels[0].sampler = { start: 0.1, end: 0.9 };
test.use({ seed: { project: scene, files: soundsFor(["Kick", "Rim"]) } });

declare global {
  interface Window {
    __renderFault(name: string, useStore: typeof import("react").useSyncExternalStore): void;
    failRender(name: string): void;
    reports: string[];
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    let broken = "";
    const subscribe = (notify: () => void) => {
      window.addEventListener("fault", notify);
      return () => window.removeEventListener("fault", notify);
    };
    window.__renderFault = (name, useStore) => {
      if (useStore(subscribe, () => broken === name)) throw new Error("/private/song-name.grooviq");
    };
    window.failRender = name => { broken = name; window.dispatchEvent(new Event("fault")); };
    window.reports = [];
    const log = console.error;
    console.error = (...args) => {
      if (args.length === 1 && String(args[0]).startsWith("Could not display ")) window.reports.push(args[0]);
      else log(...args);
    };
  });
});

const fault = (app: Page, name: string) => app.evaluate(name => window.failRender(name), name);
const retry = (app: Page) => app.getByRole("button", { name: "Show it again" });
const stop = (app: Page) => app.getByRole("button", { name: "Stop", exact: true });
const pressCount = (mock: Mock) => mock.eval<number>("m => m.state.presses.size");
const screenshot = async (app: Page, name: string) => {
  if (process.env.ERROR_EVIDENCE) await app.screenshot({ path: process.env.ERROR_EVIDENCE + "/" + name + ".png" });
};
async function edit(app: Page, mock: Mock) {
  const bpm = app.getByRole("textbox", { name: "BPM" });
  await bpm.fill("137");
  await bpm.press("Enter");
  await expect.poll(async () => (await mock.view()).bpm).toBe(137);
  await stop(app).focus();
}
async function checkControls(app: Page, mock: Mock) {
  await expect(app.locator('[aria-modal="true"]')).toHaveCount(0);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await mock.view()).bpm).toBe(120);
  await app.mouse.up();
  await stop(app).click();
  await expect.poll(async () => (await mock.calls("transport_stop")).length).toBeGreaterThan(0);
  await mock.eval("m => m.queueDialog('/qa/saved.grooviq')");
  await app.keyboard.press("ControlOrMeta+s");
  await expect.poll(async () => (await mock.view()).path).toBe("/qa/saved.grooviq");
  expect(await mock.eval("m => m.file('/qa/saved.grooviq').project.bpm")).toBe(120);
}

const areas = {
  ChannelRack: ".rack", PianoRoll: ".roll-keys", Playlist: ".playlist-seek-ruler", MixerPanel: ".mx-panel",
  SamplerEditor: ".device-window", SoundBrowser: ".sb-host", MenuPopup: ".project-name",
  OutputPopover: ".popover", Toasts: ".toasts", FindButton: ".find-button", PatternChip: ".pattern-chip",
  SoundAction: ".undo-button", Meter: ".meter", OutputChip: ".chip", SaveState: ".save-state", TransportBar: ".bpm-field",
};
for (const [area, selector] of Object.entries(areas)) {
  test(area + " can be replaced while history, Stop and Save still work", async ({ app, mock }) => {
    await edit(app, mock);
    if (area === "ChannelRack" || area === "PianoRoll") {
      if (area === "PianoRoll") await app.keyboard.press("F7");
      await app.locator(area === "PianoRoll" ? ".roll-keys" : ".channel-name").first().hover();
      await app.mouse.down();
      await expect.poll(() => pressCount(mock)).toBe(1);
      await app.mouse.move(900, 650);
    }
    if (area === "Playlist") {
      await app.keyboard.down("z");
      await expect.poll(() => pressCount(mock)).toBe(1);
    }
    if (area === "MixerPanel") await app.keyboard.press("F9");
    if (area === "SamplerEditor") {
      await app.getByRole("button", { name: "Edit the Kick sampler" }).click();
      const knob = app.getByRole("slider", { name: "Kick region start" });
      await knob.focus();
      await expect(knob).toHaveAttribute("aria-valuenow", "0.1");
      await app.keyboard.down("PageUp");
      await expect(knob).toHaveAttribute("aria-valuenow", "0.11");
    }
    if (area === "FindButton" || area === "PatternChip") {
      await app.locator(selector).click();
      await expect(app.getByRole("dialog")).toBeVisible();
    }
    if (area === "MenuPopup") {
      await app.locator(".project-name").click();
      await expect(app.getByRole("menu")).toBeVisible();
    }
    if (area === "OutputPopover") {
      await app.locator(".chip").click();
      await app.locator(".tone").click();
      await expect.poll(() => mock.eval("m => m.state.tone")).toBe(true);
    }
    if (area === "SoundBrowser") await audition(app);
    await expect(app.locator(selector).first()).toBeAttached();
    if (area === "TransportBar") await app.locator(selector).focus();
    await fault(app, area);
    if (area === "SoundBrowser") await expect.poll(async () => (await mock.calls("library_stop")).length).toBe(1);
    await expect(retry(app)).toBeVisible();
    if (area === "TransportBar") await expect(retry(app)).toBeFocused();
    await expect.poll(() => app.evaluate(() => document.activeElement !== document.body)).toBe(true);
    expect(await app.evaluate(() => window.reports)).toHaveLength(1);
    await expect.poll(() => pressCount(mock)).toBe(0);
    if (area === "OutputPopover") await expect.poll(() => mock.eval("m => m.state.tone")).toBe(false);
    if (area === "SamplerEditor") {
      await app.keyboard.up("PageUp");
      await expect.poll(() => mock.eval("m => m.state.liveParams.get('1:start')")).toBe(0.1);
    }
    if (area === "Playlist") {
      await app.keyboard.up("z");
      await screenshot(app, "playlist");
    }
    if (area === "PianoRoll") await expect(app.locator(".rack")).toBeVisible();
    await checkControls(app, mock);
    await fault(app, "");
    await retry(app).click();
    await expect(retry(app)).toHaveCount(0);
    await expect(app.locator(selector).first()).toBeAttached();
    await expect.poll(() => app.evaluate(() => document.activeElement !== document.body)).toBe(true);
    if (area === "MenuPopup") {
      await app.locator(".project-name").click();
      await expect(app.getByRole("menu")).toBeVisible();
    }
  });
}

test("repeat failure waits for a new attempt and a new song resets the panel", async ({ app, mock }) => {
  await app.setViewportSize({ width: 820, height: 640 });
  await fault(app, "Playlist");
  await retry(app).click();
  await expect(app.getByRole("alert").filter({ has: retry(app) })).toContainText("Save and restart");
  await screenshot(app, "narrow");
  expect(await app.evaluate(() => window.reports)).toEqual(["Could not display The Playlist", "Could not display The Playlist"]);
  await fault(app, "");
  await app.keyboard.press("ControlOrMeta+n");
  await expect.poll(async () => (await mock.calls("project_new")).length).toBe(1);
  await expect(app.locator(".playlist-seek-ruler")).toBeVisible();
  await expect(retry(app)).toHaveCount(0);
});

test("a broken device can still be closed", async ({ app }) => {
  await app.getByRole("button", { name: "Edit the Rim sampler" }).click();
  await app.getByRole("button", { name: "Edit the Kick sampler" }).press("Enter");
  await expect(app.getByRole("dialog")).toHaveCount(2);
  await fault(app, "SamplerEditor");
  await expect(app.getByRole("dialog", { name: "Rim sampler" })).toBeVisible();
  await app.getByRole("button", { name: "Close device" }).click();
  await expect(retry(app)).toHaveCount(0);
  await expect(app.getByRole("button", { name: "Edit the Kick sampler" })).toBeFocused();
});

test("a failed close prompt never answers and the next close asks again", async ({ app, mock }) => {
  await edit(app, mock);
  await mock.eval("m => m.requestClose()");
  await expect(app.getByRole("dialog")).toBeVisible();
  await fault(app, "ConfirmDialog");
  await expect(retry(app)).toBeVisible();
  await expect(app.getByRole("dialog")).toHaveCount(0);
  await fault(app, "");
  await mock.eval("m => m.requestClose()");
  await app.getByRole("button", { name: "Cancel" }).click();
  expect(await mock.calls("app_exit")).toHaveLength(0);
  await checkControls(app, mock);
});

test("a failed export prompt cancels and can be reopened", async ({ app, mock }) => {
  await edit(app, mock);
  await app.keyboard.press("ControlOrMeta+r");
  await expect(app.getByRole("dialog")).toBeVisible();
  await fault(app, "ExportDialog");
  await expect(retry(app)).toBeVisible();
  await retry(app).click();
  await expect(app.getByRole("alert").filter({ has: retry(app) })).toContainText("Save and restart");
  expect(await app.evaluate(() => window.reports)).toHaveLength(2);
  await checkControls(app, mock);
  await fault(app, "");
  await retry(app).click();
  await expect(app.getByRole("dialog")).toBeVisible();
  expect(await mock.calls("project_export")).toHaveLength(0);
});

test.describe("previous launch left a backup", () => {
  test.use({ seed: { project: scene, recovery: { savedAt: 1000, original: null, project: project(["Old"]) } } });
  test("a failed Restore question leaves the backup alone, even on Reload", async ({ app, mock }) => {
    await expect(app.getByRole("dialog")).toBeVisible();
    await fault(app, "RecoveryDialog");
    await expect(retry(app)).toBeVisible();
    await edit(app, mock);
    await fault(app, "App");
    await expect(app.getByRole("button", { name: "Reload" })).toBeVisible();
    await fault(app, "");
    await app.getByRole("button", { name: "Reload" }).click();
    await workspaceReady(app);
    await expect(app.getByRole("textbox", { name: "BPM" })).toHaveValue("137.00");
    expect((await mock.view()).dirty).toBe(true);
    await expect(app.getByRole("dialog")).toHaveCount(0);
    expect((await mock.calls()).filter(c => ["recovery_restore", "recovery_discard", "project_new", "project_open"].includes(c.cmd))).toEqual([]);
    expect(await mock.calls("recovery_status")).toHaveLength(1);
    await checkControls(app, mock);
  });
});

test("the last page distinguishes a failed save from a saved song", async ({ app, mock }) => {
  await edit(app, mock);
  await fault(app, "App");
  const save = app.getByRole("button", { name: "Save", exact: true });
  await mock.eval("m => m.queueDialog('/qa/song.grooviq')");
  await mock.eval("m => m.refuseNext('project_save_as', '/private/song.grooviq')");
  await save.click();
  await expect(app.getByRole("status")).toContainText("Couldn’t save");
  await mock.eval("m => m.queueDialog('/qa/song.grooviq')");
  await save.click();
  await expect(app.getByRole("status")).toContainText("Song saved");
  expect(await mock.eval("m => m.file('/qa/song.grooviq').project.bpm")).toBe(137);
  await screenshot(app, "recovery");
  await fault(app, "");
  await app.getByRole("button", { name: "Reload" }).click();
  await workspaceReady(app);
  await expect(app.getByRole("textbox", { name: "BPM" })).toHaveValue("137.00");
});

async function audition(app: Page) {
  await app.evaluate(() => {
    const shell = (window as unknown as { __TAURI_INTERNALS__: {
      invoke: (cmd: string, args?: unknown) => Promise<unknown>;
    } }).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    let end: (() => void) | undefined;
    shell.invoke = async (cmd, args) => {
      if (cmd === "library_folders") return { ticket: "0", folders: [
        { id: 1, revision: "1", status: "ready", sounds: 1, name: "Kit", limits: [], unreadable: 0 },
      ] };
      if (cmd === "library_search") return { revision: "1", next: null, hits: [{ id: "1".repeat(32), name: "Bell", folder: "" }] };
      if (cmd === "library_describe") return { kind: "audio", seconds: 1, peaks: [1] };
      if (cmd === "library_preview") return new Promise<void>(resolve => { end = resolve; });
      if (cmd === "library_stop") end?.();
      if (cmd === "library_prepare_placement") throw { kind: "confirmSwap", notes: 1 };
      return invoke(cmd, args);
    };
  });
  await app.getByRole("button", { name: "Add folder" }).click();
  await app.getByRole("option", { name: /Bell/ }).click();
  await expect(app.getByRole("option", { name: /Playing/ })).toBeVisible();
}

test("a failed swap prompt releases the placement without changing the sampler", async ({ app, mock }) => {
  await edit(app, mock);
  await audition(app);
  await expect(app.getByRole("button", { name: "Put Bell back" })).toBeVisible();
  await app.locator(".channel-name").first().press("Shift+F10");
  await app.getByRole("menuitem", { name: "Use waiting sound" }).click();
  await expect(app.getByRole("dialog")).toBeVisible();
  await fault(app, "ConfirmDialog");
  await expect(retry(app)).toBeVisible();
  await checkControls(app, mock);
  expect(await mock.calls("library_commit_placement")).toHaveLength(0);
  expect((await mock.view()).channels[0].name).toBe("Kick");
});

test("the automation menu can reopen over a live editor", async ({ app }) => {
  await app.getByRole("button", { name: "Edit the Kick sampler" }).click();
  await app.locator('[data-param="fine"]').click({ button: "right" });
  const action = app.getByRole("menuitem", { name: "Create automation clip" });
  await expect(action).toBeFocused();
  await fault(app, "CreationMenu");
  await expect(retry(app)).toBeVisible();
  await fault(app, "");
  await retry(app).click();
  await expect(action).toBeFocused();
  await action.press("Escape");
  await expect(app.getByRole("dialog", { name: "Kick sampler" })).toBeVisible();
});

test("the narrow transport menu leaves playback and project keys alone on failure", async ({ app, mock }) => {
  await app.setViewportSize({ width: 820, height: 640 });
  await edit(app, mock);
  await app.locator(".transport-more").click();
  await expect(app.getByRole("menu")).toBeVisible();
  await fault(app, "MenuPopup");
  await expect(retry(app)).toBeVisible();
  await checkControls(app, mock);
  await fault(app, "");
  await retry(app).click();
  await app.locator(".transport-more").click();
  await expect(app.getByRole("menu")).toBeVisible();
});

test("the last page waits for the current edit before reopening the native song", async ({ app, mock }) => {
  await mock.eval("m => m.holdCommand('project_edit')");
  const bpm = app.getByRole("textbox", { name: "BPM" });
  await bpm.fill("146");
  await bpm.press("Enter");
  await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
  await fault(app, "App");
  const reload = app.getByRole("button", { name: "Reload" });
  try {
    await expect(reload).toBeDisabled({ timeout: 1000 });
    await expect(app.getByRole("button", { name: "Save" })).toBeDisabled();
  } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
  await fault(app, "");
  await reload.click();
  await workspaceReady(app);
  await expect(bpm).toHaveValue("146.00");
});

test("a meter failure leaves typing in the tempo field", async ({ app, mock }) => {
  const bpm = app.getByRole("textbox", { name: "BPM" });
  await bpm.fill("14");
  await fault(app, "Meter");
  await expect(retry(app)).toBeVisible();
  await app.keyboard.type("6");
  await expect(bpm).toHaveValue("146");
  await app.keyboard.press("Enter");
  await expect.poll(async () => (await mock.view()).bpm).toBe(146);
});

test("whole-window failure stops the playing library preview exactly once", async ({ app, mock }) => {
  await audition(app);
  await fault(app, "App");
  await expect(app.getByRole("button", { name: "Reload" })).toBeEnabled();
  await expect.poll(() => mock.calls("library_stop")).toHaveLength(1);
});

for (const width of [1280, 640, 450]) {
  test("two floating failures leave playback and both retries reachable at " + width, async ({ app, mock }) => {
    await app.setViewportSize({ width, height: width === 1280 ? 800 : 560 });
    // Fail in reverse tree order. The first failure must keep the first retry.
    await fault(app, "PatternChip");
    await expect(retry(app)).toHaveCount(1);
    await fault(app, "TransportBar");
    await expect(retry(app)).toHaveCount(2);
    await screenshot(app, "stack-" + width);
    if (width === 450) await app.setViewportSize({ width, height: 220 });
    await app.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => mock.calls("transport_play")).toHaveLength(1);
    await stop(app).click();
    await expect.poll(() => mock.calls("transport_stop")).toHaveLength(1);
    await fault(app, "");
    await retry(app).first().click();
    await expect(app.locator(".pattern-chip")).toBeVisible();
    await retry(app).click();
    await expect(app.getByRole("textbox", { name: "BPM" })).toBeVisible();
  });
}

async function brokenWindow(app: Page, mock: Mock) {
  await edit(app, mock);
  await fault(app, "App");
  await expect(app.getByRole("button", { name: "Reload" })).toBeEnabled();
}

const quit = (app: Page) => app.getByRole("button", { name: "Quit without saving" });
const saveSong = (app: Page) => app.getByRole("button", { name: "Save", exact: true });

test("recovery asks before discarding an unsaved song, even on repeated close", async ({ app, mock }) => {
  await brokenWindow(app, mock);
  await mock.eval("m => m.requestClose()");
  await expect(quit(app)).toBeVisible();
  await expect(app.getByRole("status")).toContainText("Your song has unsaved changes");
  await mock.eval("m => m.requestClose()");
  await app.setViewportSize({ width: 450, height: 560 });
  await screenshot(app, "quit-narrow");
  expect(await mock.calls("app_exit")).toHaveLength(0);
  await quit(app).click();
  await expect.poll(() => mock.calls("app_exit")).toHaveLength(1);
});

test("recovery closes a saved song when the shell still holds the close", async ({ app, mock }) => {
  await brokenWindow(app, mock);
  await mock.eval("m => m.requestClose()");
  await expect(quit(app)).toBeVisible();
  await screenshot(app, "quit");
  await mock.eval("m => m.queueDialog('/qa/song.grooviq')");
  await saveSong(app).click();
  await expect(app.getByRole("status")).toContainText("Song saved");
  await expect(quit(app)).toHaveCount(0);
  expect(await mock.calls("app_exit")).toHaveLength(0);
  await mock.emit("close-requested", null);
  await expect.poll(() => mock.calls("app_exit")).toHaveLength(1);
});

for (const fail of [false, true]) {
  test("recovery waits for a running save on close, save fails = " + fail, async ({ app, mock }) => {
    await brokenWindow(app, mock);
    await mock.eval("m => { m.queueDialog('/qa/song.grooviq'); m.holdCommand('project_save_as'); }");
    if (fail) await mock.eval("m => m.refuseNext('project_save_as', 'write failed')");
    try {
      await saveSong(app).click();
      await expect.poll(() => mock.calls("project_save_as")).toHaveLength(1);
      await mock.eval("m => m.requestClose()");
      await expect(quit(app)).toHaveCount(0);
      expect(await mock.calls("app_exit")).toHaveLength(0);
    } finally { await mock.eval("m => m.releaseCommand('project_save_as')"); }
    if (fail) {
      await expect(quit(app)).toBeVisible();
      expect(await mock.calls("app_exit")).toHaveLength(0);
    } else await expect.poll(() => mock.calls("app_exit")).toHaveLength(1);
  });
}

test("recovery refuses to save over a file after an edit was rejected", async ({ app, mock }) => {
  await mock.eval("m => m.queueDialog('/qa/saved.grooviq')");
  await app.keyboard.press("ControlOrMeta+s");
  await expect.poll(async () => (await mock.view()).path).toBe("/qa/saved.grooviq");
  await mock.eval("m => m.refuseNext('project_edit', 'tempo refused')");
  const bpm = app.getByRole("textbox", { name: "BPM" });
  await bpm.fill("146");
  await bpm.press("Enter");
  await expect.poll(() => mock.calls("project_edit")).toHaveLength(1);
  await fault(app, "App");
  await expect(app.getByRole("status")).toContainText("Some edits did not go through");
  await expect(saveSong(app)).toBeDisabled();
  await mock.emit("close-requested", null);
  await expect(quit(app)).toBeVisible();
  expect(await mock.calls("project_save")).toHaveLength(0);
  expect(await mock.calls("app_exit")).toHaveLength(0);
});

test("recovery Save stops before the write when recording settlement is refused", async ({ app, mock }) => {
  await brokenWindow(app, mock);
  await mock.eval("m => m.refuseNext('pattern_edit', 'settlement refused')");
  await saveSong(app).click();
  await expect(app.getByRole("status")).toContainText("Some edits did not go through");
  expect(await mock.calls("project_save")).toHaveLength(0);
  expect(await mock.calls("project_save_as")).toHaveLength(0);
  expect((await mock.view()).dirty).toBe(true);
});
