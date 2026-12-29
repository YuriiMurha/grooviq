import type { Page } from "@playwright/test";
import { choosePickerOption, pickerButton } from "./listPickerHelpers";
import { observeNativeChange, patternChip as chip, patternList as list } from "./patternHelpers";
import { THEME_PREFERENCE_KEY } from "../src/theme/preference";
import { clickCell, colourDistance, expect, pixelsAt, project, soundsFor, test, workspaceReady } from "./fixture";

const channels = ["Kick", "Snare", "Closed hat", "Open hat", "Clap", "Percussion", "Bass"];
const beat = project(channels, {
  1: [0, 3, 6, 8, 11], 2: [4, 12], 3: [0, 2, 4, 6, 8, 10, 12, 14], 4: [2, 10], 5: [4, 12], 6: [3, 7, 10, 15], 7: [0, 6, 10],
}, { name: "After Hours — live room sessions, alternate mix 12", bpm: 116, nextId: 90 });
beat.pattern.name = "Main beat";
beat.patterns = ["Intro", "Main beat", "Bass break", "Half-time", "Snare fill", "Outro"].map((name, i) => ({
  ...beat.pattern, id: i === 1 ? 0 : 20 + i, name,
}));
beat.arrangement = {
  tracks: ["Drums", "Bass", "Percussion", "Keys"].map((name, index) => ({ id: index + 10, name, color: [0, 1, 4, 2][index], mute: false })),
  clips: [[0, 0, 0, 1], [1, 0, 1, 2], [4, 0, 3, 1], [1, 0, 4, 2], [5, 0, 6, 1],
    [2, 1, 1, 2], [2, 1, 4, 2], [3, 2, 2, 1], [3, 2, 4, 1], [0, 3, 3, 3]].map(([index, track, start, bars], i) => ({
    id: 36 + i, track: 10 + track, name: beat.patterns![index].name, startTick: start * 3840, muted: false,
    content: { type: "pattern" as const, pattern: beat.patterns![index].id, offsetTick: 0, lengthTicks: bars * 3840 },
  })),
  audioAssets: [], loopRegion: null,
};
test.use({ seed: { project: beat, files: soundsFor(channels), audioLog: [] }, reducedMotion: "reduce" });

const header = (page: Page) => page.getByRole("banner");

async function checkControls(page: Page) {
  const toolbar = header(page);
  const clipped = await toolbar.evaluate(bar => {
    const area = bar.getBoundingClientRect();
    const problems: string[] = [];
    for (const control of bar.querySelectorAll<HTMLElement>("button,input,.save-state,[role=timer],[role=img]")) {
      if (control.closest("[role=dialog], [role=menu]") || !control.getClientRects().length) continue;
      const r = control.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (r.x < 0 || r.right > innerWidth || r.top < area.top - 1 || r.bottom > area.bottom + 1 ||
          !control.contains(hit) || (control.matches(".save-state,.autosave-warning") && control.scrollWidth > control.clientWidth + 1)) {
        problems.push(control.getAttribute("aria-label") ?? control.className);
      }
    }
    return problems;
  });
  expect.soft(clipped, `toolbar at ${page.viewportSize()?.width} px`).toEqual([]);
  expect.soft(await toolbar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  for (const name of ["Play", "Stop", "Record", "Playlist", "Mixer", "Autosave failed"]) {
    await expect(toolbar.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 0.99 });
  }
  await expect(toolbar.getByRole("button", { name: beat.name })).toBeVisible();
  await expect(chip(page)).toBeVisible();
  expect(await chip(page).locator(".pattern-name").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
}

for (const theme of ["riso", "taste", "slate-system"]) {
  test(`${theme} keeps the project, save warning and transport usable with the pattern list open`, async ({ app, mock }, info) => {
    if (theme !== "riso") {
      await app.evaluate(({ key, theme }) => localStorage.setItem(key, theme), { key: THEME_PREFERENCE_KEY, theme });
      await app.reload();
      await workspaceReady(app);
    }
    await expect(app.locator("html")).toHaveAttribute("data-theme", theme);
    await app.getByRole("button", { name: "Mute Percussion" }).click();
    await mock.emit("autosave-failed", "The backup drive is full.");
    await expect(app.getByRole("button", { name: "Autosave failed" })).toBeVisible();
    await app.getByRole("status", { name: "Messages" }).getByRole("button").click();
    await app.evaluate(() => document.fonts.ready.then(() => true));
    for (const [width, height] of [[630, 400], [639, 400], [640, 400], [900, 560], [1280, 800], [1680, 1050]]) {
      await app.setViewportSize({ width, height });
      await checkControls(app);
      const plateOffset = await app.getByRole("button", { name: /^Kick( Kick.wav)?$/ }).evaluate(el => {
        const centre = (node: Element) => {
          const box = node.getBoundingClientRect();
          return box.top + box.height / 2;
        };
        return Math.max(...Array.from(el.children).filter(label => label.getClientRects().length)
          .map(label => Math.abs(centre(label) - centre(el))));
      });
      expect(plateOffset).toBeLessThanOrEqual(1);
      await app.getByRole("heading", { name: "Channel rack" }).click();
      await app.mouse.move(width - 1, height - 1);
      await app.screenshot({ path: info.outputPath(`${theme}-${width}-closed.png`), scale: "css" });
      await chip(app).click();
      await expect(list(app)).toBeInViewport({ ratio: 0.99 });
      await expect(list(app).getByRole("button", { name: "Main beat", exact: true })).toBeFocused();
      await checkControls(app);
      await app.screenshot({ path: info.outputPath(`${theme}-${width}-open.png`), scale: "css" });
      await app.keyboard.press("Escape");
      await expect(chip(app)).toBeFocused();
    }
  });
}

test("both Settings openers restore focus and the fold indicator follows scrolling", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 640, height: 400 });
  const title = app.getByRole("button", { name: beat.name });
  const settings = app.getByRole("dialog", { name: "Settings" });
  await title.press("ArrowUp");
  await app.getByRole("menuitem", { name: "Settings" }).press("Enter");
  await expect(settings.getByRole("radio", { checked: true, name: /System default/ })).toBeFocused();
  await expect(settings.getByRole("button", { name: "Test tone" })).toBeVisible();
  await expect(settings.locator(".settings-title span")).toBeVisible();
  await app.screenshot({ path: info.outputPath("settings-640.png"), scale: "css" });
  await settings.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(settings.locator(".settings-title span")).toBeHidden();
  await app.keyboard.press("Escape");
  await expect(title).toBeFocused();
  const output = header(app).getByRole("button", { name: /^Settings/ });
  await output.click();
  await settings.getByRole("button", { name: "Close Settings" }).click();
  await expect(output).toBeFocused();
  expect(await mock.calls("test_tone")).toHaveLength(0);
});

test("view buttons and F5, F6, F7 and F9 preserve the keyboard handoff", async ({ app }) => {
  await app.setViewportSize({ width: 900, height: 560 });
  const mix = header(app).getByRole("button", { name: "Mixer", exact: true });
  const timeline = app.getByRole("group", { name: "Playlist seek ruler" });
  await mix.click();
  await expect(app.getByRole("region", { name: "Mixer", exact: true })).toBeFocused();
  await app.keyboard.press("F9");
  await expect(mix).toBeFocused();
  await header(app).getByRole("button", { name: "Playlist", exact: true }).click();
  await expect(timeline).toBeFocused();
  await app.keyboard.press("F7");
  const grid = app.getByRole("group", { name: "Piano roll note grid" });
  await expect(grid).toBeFocused();
  await app.keyboard.press("F6");
  await expect(app.getByRole("button", { name: /^Kick Kick/ })).toBeFocused();
  await app.getByRole("button", { name: "Notes for Snare", exact: true }).click();
  await expect(grid).toBeFocused();
  await app.keyboard.press("F5");
  await expect(timeline).toBeFocused();
});

test("compact transport changes actual playback mode and retains it on expansion", async ({ app, mock }, info) => {
  await app.setViewportSize({ width: 640, height: 400 });
  const more = header(app).getByRole("button", { name: "Transport options" });
  await more.press("ArrowDown");
  await expect(app.getByRole("menuitemradio", { name: "Pattern" })).toBeChecked();
  const song = app.getByRole("menuitemradio", { name: "Song" });
  await expect(song).not.toBeChecked();
  await expect(app.getByRole("menuitemcheckbox", { name: "Typing keyboard" })).toBeChecked();
  await app.screenshot({ path: info.outputPath("transport-640.png"), scale: "css" });
  await song.press("Enter");
  await expect.poll(() => mock.eval("m => m.workspaceSnapshot().playMode")).toBe("song");
  await expect(more).toBeFocused();
  await more.click();
  await expect(song).toBeChecked();
  await app.getByRole("menuitemcheckbox", { name: "Typing keyboard" }).click();
  await app.setViewportSize({ width: 1280, height: 800 });
  await expect(pickerButton(app, "Playback mode")).toHaveAccessibleName("Playback mode: Song");
  await expect(app.getByRole("button", { name: "Typing keyboard" })).toHaveAttribute("aria-pressed", "false");
  await choosePickerOption(app, "Playback mode", "Pattern");
  await expect.poll(() => mock.eval("m => m.workspaceSnapshot().playMode")).toBe("pattern");
  expect((await mock.calls("arrangement_mode")).map(call => call.args.mode)).toEqual(["song", "pattern"]);
});

test("selecting, duplicating, renaming and creating use the intended pattern", async ({ app, mock }) => {
  await app.setViewportSize({ width: 640, height: 400 });
  const dialog = list(app);
  await chip(app).press("ArrowDown");
  await app.keyboard.press("ArrowDown");
  await app.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(chip(app)).toBeFocused();
  await expect(chip(app)).toHaveAccessibleName(/Bass break/);
  await chip(app).press("Enter");
  await dialog.getByRole("button", { name: "Duplicate Intro" }).click();
  await expect(dialog.getByRole("button", { name: "Intro", exact: true })).toHaveCount(2);
  await dialog.getByRole("button", { name: "Rename Bass break" }).click();
  await dialog.getByRole("textbox").fill("Breakdown");
  await app.keyboard.press("Escape");
  await expect(dialog.getByRole("button", { name: "Bass break", exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Rename Bass break" }).click();
  await dialog.getByRole("textbox").fill("Breakdown");
  await app.keyboard.press("Enter");
  await expect(chip(app)).toHaveAccessibleName(/Breakdown/);
  await dialog.getByRole("button", { name: "New", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "New pattern", exact: true })).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(chip(app)).toBeFocused();
  const edits = (await mock.calls("pattern_edit")).map(call => call.args.edit);
  expect(edits).toEqual([
    { kind: "settle" }, { kind: "select", pattern: 22 }, { kind: "duplicate", pattern: 20 },
    { kind: "rename", pattern: 22, name: "Breakdown" }, { kind: "create", name: "New pattern" },
  ]);
});

test("panel keys leave a pattern row but stay out of Rename", async ({ app }) => {
  const panel = list(app);
  const current = panel.getByRole("button", { name: "Main beat", exact: true });
  const notes = app.getByRole("group", { name: "Piano roll note grid" });
  const mixer = app.getByRole("region", { name: "Mixer", exact: true });
  await chip(app).press("ArrowDown");
  await panel.getByRole("button", { name: "Rename Main beat" }).press("Enter");
  const field = panel.getByRole("textbox");
  await field.fill("Verse");
  for (const key of ["F5", "F6", "F7", "F9"]) {
    await app.keyboard.press(key);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("Verse");
    await expect(notes).toBeHidden();
    await expect(mixer).toBeHidden();
  }
  await field.press("Escape");
  await expect(current).toBeFocused();
  for (const [key, destination] of [
    ["F7", notes], ["F9", mixer], ["F5", app.getByRole("group", { name: "Playlist seek ruler" })],
    ["F6", app.getByRole("button", { name: /^Kick Kick/ })],
  ] as const) {
    await chip(app).press("ArrowDown");
    await expect(current).toBeFocused();
    await app.keyboard.press(key);
    await expect(destination).toBeFocused();
    await expect(panel).toBeHidden();
  }
});

test("undoing the pattern being renamed clears the draft and restores focus", async ({ app }) => {
  const panel = list(app);
  await chip(app).press("ArrowDown");
  await panel.getByRole("button", { name: "New", exact: true }).press("Enter");
  await panel.getByRole("button", { name: "Rename New pattern" }).press("Enter");
  const field = panel.getByRole("textbox");
  await field.fill("Verse");
  await field.press("Tab");
  await expect(panel.getByRole("button", { name: "Save name" })).toBeFocused();
  await app.keyboard.press("ControlOrMeta+z");
  await expect(field).toBeHidden();
  await expect(panel.getByRole("button", { name: "Main beat", exact: true })).toBeFocused();
  await app.keyboard.press("ControlOrMeta+Shift+z");
  await expect(panel.getByRole("button", { name: "New pattern", exact: true })).toBeVisible();
  await expect(field).toBeHidden();
});

test("Rename keeps the next keystrokes when opened before New's focus frame", async ({ app }) => {
  const panel = list(app);
  await chip(app).press("ArrowDown");
  await app.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await app.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await panel.getByRole("button", { name: "New", exact: true }).press("Enter");
  await expect(panel.getByRole("button", { name: "New pattern", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Rename Main beat" }).press("Enter");
  const field = panel.getByRole("textbox");
  await expect(field).toBeFocused();
  await app.clock.runFor(32);
  await expect(field).toBeFocused();
  await app.keyboard.insertText("Verse");
  await expect(field).toHaveValue("Verse");
});

test("New and selection restore focus when a click leaves it on the popup", async ({ app }) => {
  const panel = list(app);
  await chip(app).press("ArrowDown");
  // macOS WebKit can activate a button without focusing it.
  await panel.focus();
  await panel.getByRole("button", { name: "New", exact: true }).dispatchEvent("click");
  const created = panel.getByRole("button", { name: "New pattern", exact: true });
  await expect(created).toBeVisible();
  await expect(panel.getByRole("button", { name: "Main beat", exact: true })).toBeFocused();
  await panel.focus();
  await created.dispatchEvent("click");
  await expect(panel).toBeHidden();
  await expect(chip(app)).toBeFocused();
  await expect(chip(app)).toHaveAccessibleName(/New pattern/);
});

test("a refused New returns to the caret in a half-written pattern name", async ({ app, mock }) => {
  const panel = list(app);
  await chip(app).press("ArrowDown");
  await panel.getByRole("button", { name: "Rename Main beat" }).press("Enter");
  const field = panel.getByRole("textbox");
  await expect(field).toBeFocused();
  await app.keyboard.insertText("Ver");
  await expect(field).toHaveValue("Ver");
  await mock.eval("m => m.refuseNext('pattern_edit', 'Wait for the current edit.')");
  await panel.getByRole("button", { name: "New", exact: true }).press("Enter");
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(field).toBeFocused();
  await app.keyboard.insertText("se");
  await expect(field).toHaveValue("Verse");
});

test("a pointer press on the list clears the native menu's remembered text focus", async ({ app, mock }) => {
  const panel = list(app);
  await chip(app).press("ArrowDown");
  await panel.getByRole("button", { name: "New", exact: true }).press("Enter");
  const added = panel.getByRole("button", { name: "New pattern", exact: true });
  await expect(added).toBeVisible();
  await panel.getByRole("button", { name: "Rename Main beat" }).press("Enter");
  const field = panel.getByRole("textbox");
  await expect(field).toBeFocused();
  await app.keyboard.insertText("Verse");
  // A native menu can take focus without focusing the button underneath the pointer.
  await field.blur();
  await added.dispatchEvent("pointerdown", { pointerId: 7 });
  await added.dispatchEvent("pointerup", { pointerId: 7 });
  await mock.emit("edit-history", false);
  await expect(added).toBeHidden();
  await expect(field).toHaveValue("Verse");
  expect((await mock.calls("arrangement_history")).map(call => call.args.undo)).toEqual([true]);
});

test("Undo from a new pattern row restores focus and menu Redo restores the pattern once", async ({ app, mock }) => {
  const panel = list(app);
  const current = panel.getByRole("button", { name: "Main beat", exact: true });
  const created = panel.getByRole("button", { name: "New pattern", exact: true });
  await chip(app).press("ArrowDown");
  await panel.getByRole("button", { name: "New", exact: true }).press("Enter");
  await expect(created).toBeVisible();
  await expect(current).toBeFocused();
  await app.keyboard.press("End");
  await expect(created).toBeFocused();
  const enabled = async () => (await mock.calls("edit_history_enabled")).at(-1)?.args;
  await expect.poll(enabled).toEqual({ undo: true, redo: false });
  await app.keyboard.press("ControlOrMeta+z");
  await expect(created).toBeHidden();
  await expect(current).toBeFocused();
  await expect.poll(enabled).toEqual({ undo: false, redo: true });
  await mock.emit("edit-history", true);
  await expect(created).toBeVisible();
  await expect(current).toBeFocused();
  expect((await mock.calls("arrangement_history")).map(call => call.args.undo)).toEqual([true, false]);
});

for (const via of ["shortcut", "menu"]) {
  test(`${via} Undo and Redo stay in Rename while pattern history is busy`, async ({ app, mock }) => {
    const history = (redo: boolean) => via === "menu" ? mock.emit("edit-history", redo)
      : app.keyboard.press(redo ? "ControlOrMeta+Shift+z" : "ControlOrMeta+z");
    const steps = async () => (await mock.calls("arrangement_history")).map(call => call.args.undo);
    const panel = list(app);
    await chip(app).press("ArrowDown");
    await panel.getByRole("button", { name: "Duplicate Intro" }).press("Enter");
    const copies = panel.getByRole("button", { name: "Intro", exact: true });
    await expect(copies).toHaveCount(2);
    await expect(panel.getByRole("button", { name: "Main beat", exact: true })).toBeFocused();
    await mock.eval("m => m.holdCommand('arrangement_history')");
    try {
      await history(false);
      await expect.poll(steps).toEqual([true]);
      await history(true);
      await panel.getByRole("button", { name: "Rename Main beat" }).press("Enter");
      const field = panel.getByRole("textbox");
      await expect(field).toBeFocused();
      await app.keyboard.insertText("Verse");
      await expect(field).toHaveValue("Verse");
      await history(false);
      await expect(field).toHaveValue("Main beat");
      await history(true);
      await expect(field).toHaveValue("Verse");
      expect(await steps()).toEqual([true]);
    } finally { await mock.eval("m => m.releaseCommand('arrangement_history')"); }
    await expect.poll(steps).toEqual([true, false]);
    await expect(copies).toHaveCount(2);
    await expect(panel.getByRole("textbox")).toHaveValue("Verse");
    await expect(panel.getByRole("textbox")).toBeFocused();
  });
}

test.describe("pattern drags", () => {
  const song = project(["Kick"], { 1: [0] }, { nextId: 5 });
  song.patterns = [song.pattern, { ...song.pattern, id: 4, name: "Break", steps: 32 }];
  test.use({ seed: { project: song, files: soundsFor(["Kick"]) } });
  for (const row of [false, true]) test(`drop the ${row ? "other pattern from its row" : "current pattern from the chip"}`, async ({ app, mock }) => {
    await app.setViewportSize({ width: 1280, height: 800 });
    const canvas = app.getByRole("application", { name: "Playlist clips" });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    if (row) await chip(app).click();
    const source = row ? list(app).getByRole("button", { name: "Break", exact: true }) : chip(app);
    const sample = () => pixelsAt(app, canvas, [{ x: 290, y: 55 }]);
    const [empty] = await sample();
    const from = (await source.boundingBox())!;
    const to = (await canvas.boundingBox())!;
    await app.mouse.move(from.x + 16, from.y + from.height / 2);
    await app.mouse.down();
    try {
      await app.mouse.move(from.x + 24, from.y + from.height / 2);
      await app.mouse.move(to.x + 72, to.y + 32, { steps: 10 });
      await app.mouse.move(to.x + 70, to.y + 32);
      await expect(list(app)).toBeHidden();
      if (row) {
        await expect.poll(async () => colourDistance((await sample())[0], empty)).toBeGreaterThan(5);
        expect(await mock.calls("arrangement_edit")).toHaveLength(0);
      }
    } finally { await app.mouse.up(); }
    await expect.poll(async () => (await mock.calls("arrangement_edit")).length).toBe(1);
    const [edit] = await mock.calls("arrangement_edit");
    expect(JSON.parse(String(edit.args.editsJson))[1].content).toMatchObject({
      type: "pattern", pattern: row ? 4 : 0, lengthTicks: row ? 7680 : 3840,
    });
    await expect(chip(app)).toHaveAccessibleName(/Pattern 1 of 2/);
    if (row) {
      await expect(app.getByRole("dialog", { name: "Patterns", includeHidden: true })).toHaveCount(0);
      await expect(chip(app)).toBeFocused();
      await chip(app).click();
      await expect(list(app)).toBeVisible();
    }
  });
});

test("a failed pattern reload can be retried without repeating the edit", async ({ app, mock }) => {
  await expect(chip(app)).toHaveAttribute("aria-busy", "false");
  await mock.eval("m => m.refuseNext('pattern_list', 'The pattern list is unavailable.')");
  await clickCell(app, 0, 1);
  const retry = header(app).getByRole("alert").getByRole("button", { name: "Reload patterns" });
  await expect(retry).toBeVisible();
  await header(app).getByRole("alert").getByRole("button", { name: "Dismiss" }).click();
  await expect(header(app).getByRole("alert")).toBeHidden();
  await chip(app).press("ArrowDown");
  await expect(retry).toBeVisible();
  // Both the picker and the Playlist can read the bank after publication.
  const before = await mock.calls("project_edit");
  const revision = (await mock.view()).notesRevision;
  await retry.click();
  await expect(retry).toBeHidden();
  await expect(chip(app)).toBeFocused();
  expect(await mock.calls("project_edit")).toEqual(before);
  expect((await mock.view()).notesRevision).toBe(revision);
});

test("dismissing a pattern load error hides only repeats of that error until recovery", async ({ app, mock }) => {
  const alert = header(app).getByRole("alert");
  const failRead = async (step: number, message: string) => {
    await expect(chip(app)).toHaveAttribute("aria-busy", "false");
    await mock.eval(`m => { m.holdCommand('pattern_list'); m.refuseNext('pattern_list', ${JSON.stringify(message)}); }`);
    try {
      await clickCell(app, 0, step);
      await expect(chip(app)).toHaveAttribute("aria-busy", "true");
    } finally { await mock.eval("m => m.releaseCommand('pattern_list')"); }
    await expect(chip(app)).toHaveAttribute("aria-busy", "false");
  };
  await failRead(1, "Read failed");
  await alert.getByRole("button", { name: "Dismiss" }).click();
  await failRead(2, "Read failed");
  await expect(alert).toBeHidden();
  await failRead(4, "Source unavailable");
  await expect(alert).toContainText("Source unavailable");
  await alert.getByRole("button", { name: "Dismiss" }).click();
  await chip(app).press("ArrowDown");
  await alert.getByRole("button", { name: "Reload patterns" }).click();
  await expect(alert).toBeHidden();
  await app.keyboard.press("Escape");
  await failRead(5, "Source unavailable");
  await expect(alert).toContainText("Source unavailable");
});

test("the Playlist offers a reload beside its failed read, then accepts input again", async ({ app, mock }) => {
  const panel = app.getByRole("region", { name: "Playlist", exact: true });
  const canvas = panel.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await mock.eval("m => m.refuseNext('arrangement_view', 'The Playlist read failed.')");
  await observeNativeChange(mock);
  const retry = panel.getByRole("alert").getByRole("button", { name: "Refresh playlist" });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(retry).toBeHidden();
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  expect(await mock.calls("arrangement_edit")).toHaveLength(0);
});

test("closing Settings stops the simulated test tone exactly once through each exit", async ({ app, mock }) => {
  const button = header(app).getByRole("button", { name: /^Settings/ });
  const settings = app.getByRole("dialog", { name: "Settings" });
  const start = settings.getByRole("button", { name: "Test tone", exact: true });
  const stop = settings.getByRole("button", { name: "Stop tone", exact: true });
  const states = async () => (await mock.calls("test_tone")).map(call => call.args.on);
  const expected: boolean[] = [];
  for (const exit of [
    () => app.keyboard.press("Escape"),
    () => settings.getByRole("button", { name: "Close Settings" }).click(),
    () => button.click(),
    () => app.getByRole("heading", { name: "Channel rack" }).click(),
  ]) {
    await button.click();
    await start.click();
    await expect(stop).toBeVisible();
    await expect(settings.getByRole("button", { name: "Stop tone", pressed: true })).toHaveCount(0);
    await exit();
    await expect(settings).toBeHidden();
    expected.push(true, false);
    await expect.poll(states).toEqual(expected);
  }
  await button.click();
  await expect(start).toBeVisible();
  expect(await states()).toEqual(expected);
});

test("a refused stop after reload leaves the inherited tone ready to stop in Settings", async ({ app, mock }) => {
  // The fake shell restarts with each navigation. Restore only the state the
  // running engine would have retained before the new page's first live frame.
  await app.addInitScript(() => {
    document.addEventListener("readystatechange", () => {
      const shell = (window as unknown as {
        __grooviqMock: { state: { tone: boolean }; refuseNext(command: string, message: string): void };
      }).__grooviqMock;
      shell.state.tone = true;
      shell.refuseNext("test_tone", "Output busy");
    }, { once: true });
  });
  await app.reload();
  const stop = app.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Stop tone" });
  await expect(stop).toBeVisible();
  const commands = async () => (await mock.calls("test_tone")).map(call => call.args.on);
  expect(await commands()).toEqual([false]);
  await stop.click();
  await expect.poll(() => mock.eval("m => m.state.tone")).toBe(false);
  await expect(app.getByRole("button", { name: "Test tone", exact: true })).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(header(app).getByRole("button", { name: /^Settings/ })).toBeFocused();
  expect(await commands()).toEqual([false, false]);
});

test.describe("a saved project with automatic backups off", () => {
  test.use({ seed: { project: beat, files: soundsFor(channels), audioLog: [], autosave: { disabled: "Another session owns the backup folder." } } });
  test("the long saved time yields to the warning at the compact boundary", async ({ app, mock }, info) => {
    await app.setViewportSize({ width: 640, height: 400 });
    const path = "/qa/After Hours — live room sessions, alternate mix 12.grooviq";
    await mock.eval(`m => m.queueDialog('${path}')`);
    await app.keyboard.press("ControlOrMeta+s");
    await expect.poll(async () => (await mock.view()).path).toBe(path);
    await app.getByRole("status", { name: "Messages" }).getByRole("button", { name: "Dismiss" }).click();
    await app.clock.setFixedTime(new Date(await app.evaluate(() => Date.now() + 720_000)));
    const saved = header(app).getByRole("timer", { name: "Saved 12 min ago" });
    const age = saved.getByText("12 min ago", { exact: true });
    const warning = header(app).getByRole("button", { name: "Autosave off" });
    await expect(saved).toHaveAttribute("title", "Saved 12 min ago");
    for (const width of [630, 635, 639, 640]) {
      await app.setViewportSize({ width, height: 400 });
      await expect(saved.getByText("Saved", { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(age).not.toBeInViewport();
      await expect(warning).toBeInViewport({ ratio: 1 });
      const play = (await header(app).getByRole("button", { name: "Play", exact: true }).boundingBox())!;
      const box = (await warning.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(play.x);
      expect(await warning.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect(await header(app).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await app.mouse.move(639, 399);
    await app.screenshot({ path: info.outputPath("saved-640.png"), scale: "css" });
    await app.setViewportSize({ width: 1680, height: 1050 });
    await expect(age).toBeInViewport({ ratio: 0.99 });
    expect(await age.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect(warning).toBeInViewport({ ratio: 1 });
  });
});

test("Escape cancels an in-list drag before dismissing, and a late selection cannot steal focus", async ({ app, mock }) => {
  const panel = list(app);
  const target = panel.getByRole("button", { name: "Bass break", exact: true });
  const first = panel.getByRole("button", { name: "Intro", exact: true });
  await chip(app).press("ArrowDown");
  const transfer = await app.evaluateHandle(() => new DataTransfer());
  try {
    await target.dispatchEvent("dragstart", { dataTransfer: transfer });
    await app.keyboard.press("Escape");
    await target.dispatchEvent("dragend", { dataTransfer: transfer });
    await expect(target).toBeFocused();
    expect(await mock.calls("arrangement_edit")).toHaveLength(0);
  } finally { await transfer.dispose(); }
  await chip(app).press("ArrowDown");
  await expect(panel.getByRole("button", { name: "Main beat", exact: true })).toBeFocused();
  await mock.eval("m => m.holdReply('pattern_edit')");
  try {
    await target.press("Enter");
    await expect(chip(app)).toHaveAttribute("aria-busy", "true");
    await app.keyboard.press("Escape");
    await expect(chip(app)).toBeFocused();
    await chip(app).press("ArrowDown");
    await app.keyboard.press("Home");
    await expect(first).toBeFocused();
  } finally { await mock.eval("m => m.releaseReply('pattern_edit')"); }
  await expect(chip(app)).toHaveAccessibleName(/Bass break/);
  await expect(first).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(chip(app)).toBeFocused();
});

test("Rename and Duplicate take the keyboard route, including a refused name and adjacent rows", async ({ app, mock }) => {
  const panel = list(app);
  await chip(app).press("ArrowDown");
  await app.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "Duplicate Main beat" })).toBeFocused();
  await app.keyboard.press("ArrowDown");
  await expect(panel.getByRole("button", { name: "Bass break", exact: true })).toBeFocused();
  await app.keyboard.press("Tab");
  await app.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "Rename Bass break" })).toBeFocused();
  await app.keyboard.press("ArrowUp");
  await expect(panel.getByRole("button", { name: "Main beat", exact: true })).toBeFocused();
  await app.keyboard.press("Tab");
  await app.keyboard.press("Tab");
  await app.keyboard.press("Enter");
  const field = panel.getByRole("textbox");
  await expect(field).toBeFocused();
  await field.fill("Bridge");
  await mock.eval("m => m.refuseNext('pattern_edit', 'Wait for the current edit.')");
  await app.keyboard.press("Tab");
  await app.keyboard.press("Enter");
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("Bridge");
  await app.keyboard.press("Enter");
  await expect(panel.getByRole("button", { name: "Bridge", exact: true })).toBeFocused();
  await app.keyboard.press("Tab");
  await app.keyboard.press("Enter");
  await expect(panel.getByRole("button", { name: "Bridge", exact: true })).toHaveCount(2);
});

test("crossing the compact boundary preserves focus when the current control disappears", async ({ app }) => {
  const play = header(app).getByRole("button", { name: "Play", exact: true });
  await app.setViewportSize({ width: 890, height: 560 });
  await pickerButton(app, "Playback mode").focus();
  await app.setViewportSize({ width: 889, height: 560 });
  await expect(play).toBeFocused();
  const more = header(app).getByRole("button", { name: "Transport options" });
  await more.press("ArrowDown");
  await expect(app.getByRole("menuitemradio", { name: "Pattern" })).toBeFocused();
  await app.setViewportSize({ width: 890, height: 560 });
  await expect(play).toBeFocused();
  await expect(app.getByRole("menu", { name: "Transport options" })).toBeHidden();
  await header(app).getByRole("button", { name: "Metronome" }).focus();
  await app.setViewportSize({ width: 889, height: 560 });
  await expect(play).toBeFocused();
});

test("the warning and time signature have full pointer targets without covering playback or project controls", async ({ app, mock }) => {
  await app.getByRole("button", { name: "Mute Percussion" }).click();
  await mock.emit("autosave-failed", "The backup drive is full.");
  await app.getByRole("status", { name: "Messages" }).getByRole("button").click();
  for (const width of [640, 1280, 900]) {
    await app.setViewportSize({ width, height: width === 640 ? 400 : width === 900 ? 560 : 800 });
    if (width === 900) {
      await app.getByRole("button", { name: /^Bass / }).press("F7");
      await expect(app.getByRole("group", { name: "Piano roll note grid" })).toBeFocused();
    }
    await checkControls(app);
    for (const label of [/^Autosave failed$/, /^Beats per bar:/, /^Beat note value:/]) {
      const area = await header(app).getByRole("button", { name: label }).evaluate(button => {
        const r = button.getBoundingClientRect();
        const cx = Math.floor(r.left + Math.min(12, r.width / 2));
        const cy = Math.floor(r.top + r.height / 2);
        const inside = (x: number, y: number) => button.contains(document.elementFromPoint(x + 0.5, y + 0.5));
        const count = (dx: number, dy: number) => {
          let n = 0;
          while (n < 24 && inside(cx + dx * (n + 1), cy + dy * (n + 1))) n++;
          return n;
        };
        return [1 + count(-1, 0) + count(1, 0), 1 + count(0, -1) + count(0, 1)];
      });
      expect.soft(Math.min(...area), `${width} · ${label} · ${area.join(" × ")}`).toBeGreaterThanOrEqual(24);
    }
  }
});
