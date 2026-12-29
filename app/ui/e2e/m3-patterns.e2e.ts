import { openPatterns } from "./patternHelpers";
import { test, expect, project, soundsFor, gridCells, clickCell } from "./fixture";
import { choosePickerOption, confirmPickerWithArrows, pickerButton } from "./listPickerHelpers";
import type { PatternsView, PatternReply } from "../src/api/patterns";
import type { Page } from "@playwright/test";

const kit = ["Kick"];
test.use({ seed: { project: project(kit, { 1: [0] }), files: soundsFor(kit) } });
async function invoke<T>(page: Page, command: string, args: Record<string, unknown> = {}): Promise<T> {
  return page.evaluate(async ({ command, args }) => {
    const shell = window as unknown as { __TAURI_INTERNALS__: { invoke: (name: string, args: Record<string, unknown>) => Promise<unknown> } };
    return shell.__TAURI_INTERNALS__.invoke(command, args);
  }, { command, args }) as Promise<T>;
}
const list = (page: Page) => invoke<PatternsView>(page, "pattern_list");
const edit = (page: Page, state: PatternsView, change: Record<string, unknown>) =>
  invoke<PatternReply>(page, "pattern_edit", { generation: state.generation, revision: state.revision, edit: change });

test("playback mode changes once on confirmation", async ({ app, mock }) => {
  const mode = pickerButton(app, "Playback mode");
  const commands = () => mock.calls("arrangement_mode");
  const appliedMode = () => mock.eval<string>("(m) => m.workspaceSnapshot().playMode");
  await expect(mode).toBeEnabled();
  await confirmPickerWithArrows(app, "Playback mode", "Pattern", "Song", 3, async () => {
    expect(await commands()).toHaveLength(0);
    expect(await appliedMode()).toBe("pattern");
  });
  await expect(mode).toBeEnabled();
  expect(await appliedMode()).toBe("song");
  expect((await commands()).map((call) => call.args.mode)).toEqual(["song"]);

  await choosePickerOption(app, "Playback mode", "Song");
  expect((await commands()).map((call) => call.args.mode)).toEqual(["song"]);

  await mock.eval("(m) => m.holdCommand('arrangement_mode')");
  try {
    await choosePickerOption(app, "Playback mode", "Pattern");
    await expect(mode).toBeDisabled();
    await expect(mode).toHaveAccessibleDescription("Wait for the playback mode to finish changing.");
    await mode.press("Enter");
    await expect(mode).toBeFocused();
    await expect(app.getByRole("listbox", { name: "Playback mode" })).toBeHidden();
    await expect.poll(async () => (await commands()).map((call) => call.args.mode)).toEqual(["song", "pattern"]);
  } finally {
    await mock.eval("(m) => m.releaseCommand('arrangement_mode')");
  }
  await expect(mode).toBeEnabled();
  await expect(mode).toHaveAccessibleName("Playback mode: Pattern");
  expect(await appliedMode()).toBe("pattern");
});

for (const generationChanges of [false, true]) {
  test(`playback mode ${generationChanges ? "rejects a different generation" : "adopts the same generation"} on final readback`, async ({ app, mock }) => {
    const mode = pickerButton(app, "Playback mode");
    const bpm = app.getByRole("textbox", { name: "BPM" });
    await expect(mode).toHaveAccessibleName("Playback mode: Pattern");
    await expect(mode).toBeEnabled();
    const { generation, bpm: originalBpm } = await mock.view();
    const readbackBpm = 137;
    const before = await mock.eval<number>(`(m) => {
      m.holdCommand('project_view');
      return m.calls.length;
    }`);
    try {
      await choosePickerOption(app, "Playback mode", "Song");
      await expect.poll(async () => (await mock.calls()).slice(before)
        .filter(({ cmd }) => ["arrangement_view", "arrangement_mode", "project_view"].includes(cmd)))
        .toMatchObject([
          { cmd: "arrangement_view" },
          { cmd: "arrangement_mode", args: { generation, mode: "song" } },
          { cmd: "arrangement_view" },
          { cmd: "project_view" },
        ]);
      expect(await mock.eval("(m) => m.workspaceSnapshot()")).toMatchObject({ generation, playMode: "song" });
      await expect(mode).toBeDisabled();
      await expect(mode).toHaveAccessibleName("Playback mode: Pattern");
      await expect(bpm).toHaveValue(originalBpm.toFixed(2));

      // Only the held read's backend state changes here. The renderer receives no replacement event.
      await mock.eval(`(m) => {
        m.state.project.bpm = ${readbackBpm};
        m.state.generation += ${generationChanges ? 1 : 0};
      }`);
    } finally {
      await mock.eval("(m) => m.releaseCommand('project_view')");
    }

    await expect(mode).toBeEnabled();
    if (generationChanges) {
      await expect(app.getByText("The project changed during the mode change.", { exact: true })).toBeVisible();
      await expect(mode).toHaveAccessibleName("Playback mode: Pattern");
      await expect(bpm).toHaveValue(originalBpm.toFixed(2));

      // A retry can reach settlement and consume the refusal once the transition guard clears.
      await choosePickerOption(app, "Playback mode", "Song");
      await expect(app.getByRole("alert").filter({ hasText: "Pending edits were refused." })).toBeVisible();
    } else {
      await expect(mode).toHaveAccessibleName("Playback mode: Song");
      await expect(bpm).toHaveValue(readbackBpm.toFixed(2));
    }
  });
}

test("playback mode stays disabled while a pattern edit is pending", async ({ app, mock }) => {
  const mode = pickerButton(app, "Playback mode");
  await expect(mode).toBeEnabled();
  await mock.eval("(m) => m.holdCommand('pattern_edit')");
  try {
    await (await openPatterns(app)).getByRole("button", { name: "New", exact: true }).click();
    await expect(mode).toBeDisabled();
    await expect(mode).toHaveAccessibleDescription("Wait for the pattern edit to finish.");
    await mode.press("ArrowDown");
    await expect(mode).toBeFocused();
    await expect(app.getByRole("listbox", { name: "Playback mode" })).toBeHidden();
    expect(await mock.calls("arrangement_mode")).toHaveLength(0);
  } finally {
    await mock.eval("(m) => m.releaseCommand('pattern_edit')");
  }
  await expect(mode).toBeEnabled();
});

test("playback mode stays disabled until the new project's mode loads", async ({ app, mock }) => {
  const mode = pickerButton(app, "Playback mode");
  await expect(mode).toBeEnabled();
  await mock.eval("(m) => m.holdCommand('arrangement_view')");
  try {
    await app.keyboard.press("ControlOrMeta+n");
    await expect(mode).toHaveAccessibleName("Playback mode: Loading…");
    await expect(mode).toBeDisabled();
    await expect(mode).toHaveAccessibleDescription("Playback mode is loading.");
    await mode.press("Enter");
    await expect(mode).toBeFocused();
    await expect(app.getByRole("listbox", { name: "Playback mode" })).toBeHidden();
    expect(await mock.calls("arrangement_mode")).toHaveLength(0);
  } finally {
    await mock.eval("(m) => m.releaseCommand('arrangement_view')");
  }
  await expect(mode).toBeEnabled();
});

for (const roll of [false, true]) {
  test(`queued Undo and Redo advance their own revisions with the roll ${roll ? "open" : "closed"}`, async ({ app, mock }) => {
    await clickCell(app, 0, 2);
    await clickCell(app, 0, 4);
    await expect.poll(() => mock.eval("(m) => m.notes().length")).toBe(3);
    if (roll) {
      await app.keyboard.press("F7");
      await expect(app.getByLabel("Piano roll notes")).toBeVisible();
    }
    for (const [undo, shortcut, remaining] of [
      [true, "ControlOrMeta+z", 1],
      [false, "ControlOrMeta+Shift+z", 3],
    ] as const) {
      const command = "arrangement_history";
      const before = (await mock.calls(command)).length;
      await mock.eval(`(m) => m.holdCommand('${command}')`);
      await app.keyboard.press(shortcut);
      await expect.poll(async () => (await mock.calls(command)).length).toBe(before + 1);
      await app.keyboard.press(shortcut);
      expect((await mock.calls(command)).length).toBe(before + 1);
      await mock.eval(`(m) => m.releaseCommand('${command}')`);
      await expect.poll(async () => (await mock.calls(command)).length).toBe(before + 2);
      expect((await mock.calls(command)).slice(before).map((call) => call.args.undo)).toEqual([undo, undo]);
      await expect.poll(() => mock.eval("(m) => m.notes().length")).toBe(remaining);
    }
  });
}

test("canonical pattern replies preserve independent notes, undo and monotonic identities", async ({ app }) => {
  const initial = await list(app);
  const duplicated = await edit(app, initial, { kind: "duplicate", pattern: initial.selected });
  expect(duplicated.status).toBe("applied");
  const b = duplicated.state.patterns.find((p) => p.id !== initial.selected)!.id;
  const selected = await edit(app, duplicated.state, { kind: "select", pattern: b });
  expect(selected.status).toBe("applied");
  const stamp = { generation: selected.state.generation, patternId: b, revision: selected.state.view.notesRevision };
  await invoke(app, "project_edit", { generation: stamp.generation, stamp, edit: { kind: "clearStep", channel: 1, step: 0 } });
  const cleared = await list(app);
  expect(cleared.view.pattern.cells["1"][0]).toBeNull();
  const back = await edit(app, cleared, { kind: "select", pattern: initial.selected });
  expect(back.state.view.pattern.cells["1"][0]).toBe(0.8);
  const again = await edit(app, back.state, { kind: "select", pattern: b });
  await invoke(app, "arrangement_history", { generation: again.state.generation, revision: again.state.arrangementRevision, undo: true });
  const undone = await list(app);
  expect(undone.view.pattern.cells["1"][0]).toBe(0.8);
  const refused = await edit(app, initial, { kind: "rename", pattern: initial.selected, name: "stale" });
  expect(refused.status).toBe("refused");
  if (refused.status === "refused") expect(refused.reason).toBe("staleRevision");
  expect(refused.state).toEqual(undone);
  const deleted = await edit(app, undone, { kind: "delete", pattern: b });
  const created = await edit(app, deleted.state, { kind: "create", name: "C" });
  const c = created.state.patterns.find((p) => p.name === "C")!.id;
  expect(c).toBeGreaterThan(b);
  await invoke(app, "project_save_as", { path: "/qa/projects/patterns.grooviq" });
  await invoke(app, "project_new");
  await invoke(app, "project_open", { path: "/qa/projects/patterns.grooviq" });
  const reopened = await list(app);
  expect(reopened.revision).toBe(created.state.revision);
  expect(reopened.generation).toBeGreaterThan(created.state.generation);
  expect(reopened.patterns.map((p) => [p.id,p.name])).toEqual(created.state.patterns.map((p) => [p.id,p.name]));
  expect(reopened.view.pattern.cells["1"][0]).toBe(0.8);
  const next = await edit(app, reopened, { kind:"create", name:"D" });
  expect(next.state.patterns.find((p) => p.name === "D")!.id).toBeGreaterThan(c);
});

test("a step held across selection is refused without clearing the new pattern", async ({ app, mock }) => {
  const state = await list(app);
  const created = await edit(app, state, { kind: "create", name: "B" });
  const b = created.state.patterns.find((p) => p.name === "B")!.id;
  // The real canvas captures A's stamp at pointer-down; the IPC selects B while it is held.
  const canvas = app.getByLabel("Step grid");
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const firstCell = (await gridCells(app))(0, 0);
  await app.mouse.move(box!.x + firstCell.x, box!.y + firstCell.y);
  await app.mouse.down();
  const selected = await edit(app, created.state, { kind: "select", pattern: b });
  await app.mouse.up();
  await expect.poll(async () => (await mock.calls("project_edit")).length).toBeGreaterThan(0);
  expect((await list(app)).view.pattern.cells["1"]).toEqual(Array(16).fill(null));
  expect((await list(app)).selected).toBe(selected.state.selected);
});

test("a refused queued roll edit aborts Save and Open before any file command", async ({ app, mock }) => {
  await app.keyboard.press("F7");
  await expect(app.getByLabel("Piano roll notes")).toBeVisible();
  await mock.eval("(m) => m.refuseNext('notes_edit', 'expanded song budget')");
  const canvas = app.getByLabel("Piano roll notes");
  const box = await canvas.boundingBox();
  await app.mouse.click(box!.x + 240, box!.y + box!.height / 2);
  await expect.poll(async () => (await mock.calls("notes_edit")).length).toBeGreaterThan(0);
  await mock.eval("(m) => m.queueDialog('/qa/projects/refused')");
  await app.keyboard.press("ControlOrMeta+s");
  await expect(app.getByRole("status", { name: "Messages" })).toContainText("could not be applied");
  expect(await mock.calls("project_save_as")).toHaveLength(0);
  expect(await mock.calls("project_open")).toHaveLength(0);
  // A second refused gesture must also abort an actual Open attempt, including Don't save.
  await mock.eval("(m) => { m.refuseNext('notes_edit', 'expanded song budget'); m.files.set('/qa/projects/next.grooviq', { kind:'project', project:JSON.parse(JSON.stringify(m.state.project)) }); }");
  await app.mouse.click(box!.x + 280, box!.y + box!.height / 2);
  await expect.poll(async () => (await mock.calls("notes_edit")).length).toBeGreaterThan(1);
  await mock.eval("(m) => m.queueDialog('/qa/projects/next.grooviq')");
  await app.keyboard.press("ControlOrMeta+o");
  const discard = app.getByRole("button", { name: "Don't save", exact: true });
  if (await discard.isVisible()) await discard.click();
  await expect(app.getByRole("status", { name: "Messages" })).toContainText("could not be applied");
  expect(await mock.calls("project_open")).toHaveLength(0);
});
