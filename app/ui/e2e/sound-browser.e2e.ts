import type { Page } from "@playwright/test";
import type { PlacementRequest, ProjectView } from "../src/api/generated/contract";
import { clickCell, expect, generatedWav, grid, gridCells, pixelsAt, presetValues, project, soundsFor, test, workspaceReady } from "./fixture";
import { at, openRoll, sessionNotes } from "./rollHelpers";

const nextProject = "/qa/next.grooviq";
const bell = "/qa/sounds/Bell.wav";
test.use({ seed: {
  project: project(["Kick"], {}, { arrangement: {
    tracks: [{ id: 7, name: "Hits", color: 3, mute: false }], clips: [], audioAssets: [], loopRegion: null,
  } }),
  files: { ...soundsFor(["Kick", "Rim", "Hat"]), [bell]: { kind: "sample", wav: generatedWav() },
    [nextProject]: { kind: "project", project: project(["Hat"]) } },
} });

type Probe = { sliceNotes?: number; searched?: number; preparing: boolean; ready: boolean; release?: () => void };
type Shell = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
type Host = Window & { __TAURI_INTERNALS__: Shell; probe: Probe;
  __grooviqMock: { initialHit(channel: number, pattern: number, step: number): ProjectView };
};

// Supply generated library results to the empty-library mock. Exercise its
// existing rack, Playlist and history commands for the resulting edits.
async function openLibrary(app: Page, hold?: "prepare" | "description") {
  await app.evaluate(hold => {
    const host = window as unknown as Host;
    const shell = host.__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    const probe = host.probe = { preparing: false, ready: false } as Probe;
    const description = hold === "description" ? new Promise<void>(resolve => { probe.release = resolve; }) : undefined;
    const hits = ["Bell", "Rim"].map((name, i) => ({ id: String(i + 1).repeat(32), name, folder: "" }));
    let request: PlacementRequest;
    let ticket = 0;
    let revision = 1;
    shell.invoke = async (cmd, args) => {
      if (cmd === "library_refresh") { revision++; return; }
      if (cmd === "library_contains") return true;
      if (cmd === "library_folders") return { ticket: "0", restoring: false, notice: null, folders: [
        { id: 1, revision: String(revision), status: "ready", sounds: hits.length, name: "Kit", limits: [], unreadable: 0 },
      ] };
      if (cmd === "library_search") {
        probe.searched = revision;
        const matches = hits.filter(hit => hit.name.toLowerCase().includes(String(args?.text ?? "").toLowerCase()));
        return { revision: String(revision), next: null, hits: args?.category === "All" ? matches : [] };
      }
      if (cmd === "library_describe") {
        await description;
        return { kind: "audio", seconds: 1, peaks: [1] };
      }
      if (cmd === "library_preview") return;
      if (cmd === "library_prepare_placement") {
        request = args?.request as PlacementRequest;
        const { destination } = request;
        if (destination.kind === "swap") {
          const view = await invoke("project_view") as ProjectView;
          if (view.channels.find(c => c.id === destination.channel)?.sampleRevision !== destination.sampleRevision) {
            throw { kind: "samplerChanged" };
          }
          if (probe.sliceNotes && !destination.confirmed) throw { kind: "confirmSwap", notes: probe.sliceNotes };
          if (destination.confirmed !== (probe.sliceNotes ?? 0)) throw { kind: "samplerChanged" };
        }
        probe.preparing = true;
        if (hold === "prepare" && !ticket) await new Promise<void>(resolve => { probe.release = resolve; });
        probe.ready = true;
        return ++ticket;
      }
      if (cmd !== "library_commit_placement") return invoke(cmd, args);
      if (args?.ticket !== ticket) throw new Error("Unexpected ticket");
      const { generation, destination, id } = request;
      const name = hits.find(h => h.id === id)!.name;
      const path = "/qa/sounds/" + name + ".wav";
      if (destination.kind === "clip") {
        const { revision } = await invoke("arrangement_view", { offset: 0, limit: 1 }) as { revision: number };
        const arrangement = await invoke("audio_import", { generation, revision, path, ticket, name,
          track: destination.track, startTick: destination.startTick });
        return { kind: "clip", arrangement, undo: await invoke("history_head", { undo: true }) };
      }
      let view = (destination.kind === "swap"
        ? await invoke("channel_set_sample", { generation, channel: destination.channel, path })
        : await invoke("channel_add", { generation, path })) as ProjectView;
      if (destination.kind === "hit") {
        view = host.__grooviqMock.initialHit(view.channels.at(-1)!.id, destination.pattern, destination.step);
      }
      const pattern = destination.kind === "hit" ? { id: view.pattern.id, name: view.pattern.name,
        steps: view.pattern.steps, revision: view.notesRevision } : null;
      return { kind: "sampler", view, pattern, undo: await invoke("history_head", { undo: true }) };
    };
  }, hold);
  await app.getByRole("button", { name: "Add folder" }).click();
}

async function startBell(app: Page) {
  await app.getByRole("option", { name: /Bell/ }).click();
  await app.getByRole("listbox").press("Enter");
  await app.waitForFunction(() => (window as unknown as Host).probe.preparing);
}

async function ready(app: Page) {
  await app.evaluate(() => (window as unknown as Host).probe.release?.());
  await app.waitForFunction(() => (window as unknown as Host).probe.ready);
  // Give the placement loop four chances to commit while still blocked.
  await app.clock.runFor(160);
}

async function dragToStep(app: Page) {
  const box = (await grid(app).boundingBox())!;
  const cell = (await gridCells(app))(0, 3);
  await app.getByRole("option", { name: /Rim/ }).hover();
  await app.mouse.down();
  await app.mouse.move(box.x + cell.x, box.y + cell.y, { steps: 6 });
  await expect(app.getByRole("button", { name: "Add Rim at step 4", exact: true })).toBeVisible();
}

test("a second drag keeps the first prepared sound and the captured step", async ({ app, mock }) => {
  await app.clock.install();
  await openLibrary(app, "prepare");
  await startBell(app);
  await app.setViewportSize({ width: 640, height: 650 });
  await app.getByRole("button", { name: "Sounds", exact: true }).click();
  await dragToStep(app);
  await app.locator(".rack-grid").evaluate(grid => { grid.scrollLeft = 46; });
  await expect(app.locator(".sound-action")).toContainText("step 6");
  await ready(app);
  expect(await mock.calls("channel_add")).toHaveLength(0);
  await app.mouse.up();
  await expect.poll(async () => (await mock.view()).channels.map(c => c.name)).toEqual(["Kick", "Bell", "Rim"]);
  const rim = (await mock.view()).channels[2].id;
  await expect.poll(async () => (await mock.view()).pattern.cells[rim].findIndex(v => v !== null)).toBe(5);
});

test("drop a named sound on a Playlist track without adding a channel", async ({ app, mock }) => {
  await openLibrary(app);
  const canvas = app.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  const box = (await canvas.boundingBox())!;
  await app.getByRole("option", { name: /Bell/ }).hover();
  await app.mouse.down();
  await app.mouse.move(box.x + 60, box.y + 32, { steps: 8 });
  await app.mouse.up();
  await expect(app.locator(".sound-action")).toContainText("Added Bell");
  expect((await mock.calls("audio_import"))[0].args).toMatchObject({ name: "Bell", track: 7, startTick: 960 });
  expect(await mock.calls("channel_add")).toHaveLength(0);
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  await expect(playlist.getByRole("status")).toHaveText("1 clips");
  await app.getByRole("button", { name: /^Undo:/ }).click();
  await expect(playlist.getByRole("status")).toHaveText("0 clips");
});

test.describe("known sound duration", () => {
  const song = project(["Kick"], {}, { bpm: 120, nextId: 10, arrangement: {
    tracks: [{ id: 7, name: "Hits", color: 3, mute: false }, { id: 8, name: "Room", color: 1, mute: false }],
    clips: [{ id: 9, track: 7, name: "Later beat", startTick: 2400, muted: false,
      content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 3840 } }],
    audioAssets: [], loopRegion: null,
  } });
  const wav = generatedWav({ rate: 8000, samples: Array.from({ length: 8000 }, (_, i) => Math.round(16000 * Math.sin(i / 10))) });
  test.use({ seed: { project: song, files: { ...soundsFor(["Kick"]), [bell]: { kind: "sample", wav } } } });

  test("previews the whole sound below a later clip and reveals the accepted row", async ({ app, mock }) => {
    await app.clock.install();
    await openLibrary(app, "prepare");
    const playlist = app.getByRole("region", { name: "Playlist", exact: true });
    const canvas = playlist.getByRole("application", { name: "Playlist clips" });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    const box = (await canvas.boundingBox())!;
    // One second spans x=48..144. Only the second row should change, including past one snap.
    const pixels = () => pixelsAt(app, canvas, [{ x: 70, y: 42 }, { x: 126, y: 106 }, { x: 158, y: 106 }]);
    const before = await pixels();
    await app.getByRole("option", { name: /Bell.*1\.00 s/ }).hover();
    await app.mouse.down();
    await app.mouse.move(box.x + 60, box.y + 32, { steps: 8 });
    await expect.poll(async () => (await pixels())[1]).not.toEqual(before[1]);
    const shown = await pixels();
    expect(shown[0]).toEqual(before[0]);
    expect(shown[2]).toEqual(before[2]);
    await expect(app.locator(".sound-action")).toContainText("at bar 1, beat 2 on Room");
    await app.mouse.up();
    await app.waitForFunction(() => (window as unknown as Host).probe.preparing);
    const selection = playlist.getByRole("button", { name: /^Selected playlist clip:/ });
    await expect(selection).toHaveAccessibleName("Selected playlist clip: None");
    await ready(app);
    await expect(selection).toHaveAccessibleName(/Bell.*Track 2 · 960 ticks$/);
    await expect(playlist.getByRole("status")).toHaveText("No room on Hits. Placed on Room.");
    expect((await mock.calls("audio_import"))[0].args).toMatchObject({ track: 7, startTick: 960 });
    await app.getByRole("button", { name: /^Undo:/ }).click();
    await expect(playlist.getByRole("status")).toHaveText("1 clips");
    await expect(selection).toHaveAccessibleName("Selected playlist clip: None");
  });
});

test.describe("full Playlist", () => {
  const tracks = Array.from({ length: 256 }, (_, i) => ({ id: i + 2, name: `Row ${i + 1}`, color: 3, mute: false }));
  test.use({ seed: { project: project(["Kick"], {}, { nextId: 514, arrangement: {
    tracks, audioAssets: [], loopRegion: null,
    clips: tracks.map(({ id }, i) => ({ id: 258 + i, track: id, name: "Later beat", startTick: 2400, muted: false,
      content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 3840 } })),
  } }), files: soundsFor(["Kick", "Bell"]) } });

  test("a late duration refuses a stationary drop before preparation", async ({ app, mock }) => {
    await openLibrary(app, "description");
    const canvas = app.getByRole("application", { name: "Playlist clips" });
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    const box = (await canvas.boundingBox())!;
    await app.getByRole("option", { name: /Bell/ }).hover();
    await app.mouse.down();
    await app.mouse.move(box.x + 60, box.y + 32, { steps: 8 });
    const line = app.locator(".sound-action");
    await expect(line).toContainText("on Row 1");
    await app.evaluate(() => (window as unknown as Host).probe.release?.());
    await expect(line).toContainText("256 tracks");
    const reason = await line.locator(".sound-message").innerText();
    await app.mouse.up();
    await expect(app.getByRole("status").filter({ hasText: reason })).toHaveCount(1);
    expect(await app.evaluate(() => (window as unknown as Host).probe.preparing)).toBe(false);
    expect(await mock.calls("audio_import")).toHaveLength(0);

    // A second drop past the occupied span must replace the refusal.
    await app.getByRole("option", { name: /Bell/ }).hover();
    await app.mouse.down();
    await app.mouse.move(box.x + 390, box.y + 32, { steps: 8 });
    await expect(line).toContainText("on Row 1");
    await app.mouse.up();
    await expect(line).toContainText("Added Bell");
    await expect(line).not.toContainText(reason);
  });
});

test("Escape cancels the drag and preserves the earlier choice and Playlist position", async ({ app, mock }) => {
  await openLibrary(app);
  const canvas = app.getByRole("application", { name: "Playlist clips" });
  const before = (await canvas.boundingBox())!;
  const pixels = () => pixelsAt(app, canvas, [{ x: 56, y: 42 }]);
  const background = await pixels();
  await app.getByRole("option", { name: /Bell/ }).click();
  const waiting = app.getByRole("button", { name: "Add Bell at step 4", exact: true });
  await expect(waiting).toBeVisible();
  expect(await canvas.boundingBox()).toEqual(before);
  await dragToStep(app);
  expect(await canvas.boundingBox()).toEqual(before);
  await app.mouse.move(before.x + 60, before.y + 32, { steps: 5 });
  await expect.poll(pixels).not.toEqual(background);
  await app.keyboard.press("Escape");
  await expect.poll(pixels).toEqual(background);
  await app.mouse.up();
  await expect(waiting).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(waiting).toHaveCount(0);
  expect(await canvas.boundingBox()).toEqual(before);
  expect(await mock.calls("channel_add")).toHaveLength(0);
});

test.describe("a scrolling rack", () => {
  const names = Array.from({ length: 20 }, (_, i) => "Kick " + (i + 1));
  test.use({ seed: { project: project(names), files: soundsFor([...names, "Bell"]) } });

  test("Enter reveals the new channel and Undo remains available across a dialog", async ({ app, mock }) => {
    await app.clock.install();
    await openLibrary(app);
    await startBell(app);
    const line = app.locator(".sound-action");
    await expect(line).toContainText("Added Bell");
    await expect(app.getByRole("group", { name: "Bell", exact: true })).toBeInViewport();
    await expect(app.getByRole("listbox")).toBeFocused();
    await expect(app.getByRole("option", { selected: true })).toHaveCount(0);
    await expect(app.getByRole("group", { name: "Waiting sound" })).toHaveCount(0);
    await app.keyboard.press("ControlOrMeta+o");
    await expect(app.getByRole("dialog")).toBeVisible();
    await app.clock.runFor(5500);
    await app.getByRole("button", { name: "Cancel", exact: true }).click();
    await line.getByRole("button", { name: /^Undo:/ }).click();
    await expect.poll(async () => (await mock.view()).channels.map(c => c.name)).toEqual(names);
  });
});

test("the Open picker holds a ready sound until Cancel or a different project", async ({ app, mock }) => {
  await app.clock.install();
  const modifier = await app.evaluate(() => /^Mac/.test(navigator.platform) ? "Meta" : "Control");
  for (const chosen of [null, nextProject]) {
    if (chosen) { await app.reload(); await workspaceReady(app); }
    await openLibrary(app, "prepare");
    await mock.eval("m => m.holdCommand('plugin:dialog|open')");
    await mock.eval("m => m.queueDialog(" + JSON.stringify(chosen) + ")");
    await startBell(app);
    await app.keyboard.press(modifier + "+o");
    await expect.poll(async () => (await mock.calls("plugin:dialog|open")).length).toBe(1);
    await ready(app);
    expect(await mock.calls("channel_add")).toHaveLength(0);
    await mock.eval("m => m.releaseCommand('plugin:dialog|open')");
    await expect.poll(async () => (await mock.view()).channels.map(c => c.name)).toEqual(chosen ? ["Hat"] : ["Kick", "Bell"]);
    if (chosen) {
      await expect(app.locator(".sound-action")).toContainText("Bell");
      expect(await mock.calls("channel_add")).toHaveLength(0);
    }
  }
});

test("an empty step opens Sounds and Enter adds just the channel", async ({ app, mock }) => {
  await app.setViewportSize({ width: 900, height: 560 });
  const empty = app.getByRole("button", { name: "Open Sounds", exact: true });
  await empty.click();
  await expect(app.getByRole("button", { name: "Add folder" })).toBeFocused();
  await openLibrary(app);
  await app.keyboard.press("Escape");
  await empty.press("Enter");
  await expect(app.getByRole("textbox", { name: "Search sounds" })).toBeFocused();
  expect(await mock.calls("channel_add")).toHaveLength(0);
  await startBell(app);
  await expect.poll(async () => (await mock.view()).channels.map(c => c.name)).toEqual(["Kick", "Bell"]);
  await expect(app.getByRole("listbox")).toBeFocused();
  expect(await mock.calls("project_edit")).toEqual([]);
});

test("putting a waiting sound back leaves the rack and Playlist in place", async ({ app, mock }) => {
  await openLibrary(app);
  const empty = app.getByRole("button", { name: "Open Sounds", exact: true });
  await empty.click();
  await expect(app.getByRole("textbox", { name: "Search sounds" })).toBeFocused();
  const cell = await empty.locator('[data-waiting-step="3"]').boundingBox();
  const playlist = app.locator(".playlist");
  const before = await playlist.boundingBox();
  await app.getByRole("option", { name: /Bell/ }).click();
  const putBack = app.getByRole("button", { name: "Put Bell back" });
  await expect(putBack).toBeVisible();
  expect(await app.getByRole("button", { name: "Add Bell at step 4", exact: true }).boundingBox()).toEqual(cell);
  expect(await playlist.boundingBox()).toEqual(before);
  await putBack.press("Enter");
  await expect(app.getByRole("button", { name: "+ Add channel" })).toBeFocused();
  await expect(app.getByRole("option", { selected: true })).toHaveCount(0);
  expect(await empty.locator('[data-waiting-step="3"]').boundingBox()).toEqual(cell);
  expect(await playlist.boundingBox()).toEqual(before);
  expect(await mock.calls("channel_add")).toHaveLength(0);
  expect(await mock.calls("project_edit")).toEqual([]);
});

test("clicking Put back returns the keyboard to Add channel", async ({ app }) => {
  await openLibrary(app);
  await app.getByRole("option", { name: /Bell/ }).click();
  await app.getByRole("button", { name: "Put Bell back" }).click();
  await expect(app.getByRole("button", { name: "+ Add channel" })).toBeFocused();
});

async function focusWaitingStep(app: Page) {
  await openLibrary(app);
  await app.getByRole("option", { name: /Bell/ }).click();
  await app.getByRole("button", { name: "Add Bell at step 4", exact: true }).focus();
}

test("Enter in the sound list keeps focus there after leaving a waiting step", async ({ app, mock }) => {
  await focusWaitingStep(app);
  const list = app.getByRole("listbox");
  await list.press("Enter");
  await expect(app.getByRole("group", { name: "Waiting sound" })).toHaveCount(0);
  expect((await mock.view()).channels.map(c => c.name)).toEqual(["Kick", "Bell"]);
  await expect(list).toBeFocused();
});

async function loseLastFolder(app: Page) {
  await app.evaluate(() => {
    const shell = (window as unknown as Host).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    shell.invoke = async (cmd, args) => cmd === "library_folders"
      ? { ticket: "0", restoring: false, notice: null, folders: [] }
      : invoke(cmd, args);
  });
  // Receive a new folder list without moving the keyboard to the Refresh button.
  await app.getByRole("button", { name: "Refresh folder" }).dispatchEvent("click");
  await expect(app.getByRole("group", { name: "Waiting sound" })).toHaveCount(0);
}

test("losing the last folder returns the keyboard from a waiting step to Add channel", async ({ app, mock }) => {
  await focusWaitingStep(app);
  await loseLastFolder(app);
  await expect(app.getByRole("button", { name: "+ Add channel" })).toBeFocused();
  expect(await mock.calls("channel_add")).toHaveLength(0);
});

test("losing the last folder preserves focus moved from a waiting step to Swing", async ({ app }) => {
  await focusWaitingStep(app);
  const swing = app.getByRole("slider", { name: "Swing" });
  await swing.focus();
  await loseLastFolder(app);
  await expect(swing).toBeFocused();
});

test("Escape stops the preview first, then puts the waiting sound back and restores focus", async ({ app, mock }) => {
  await openLibrary(app);
  await app.evaluate(() => {
    const shell = (window as unknown as Host).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    let finish: () => void;
    shell.invoke = (cmd, args) => {
      if (cmd === "library_preview") return new Promise<void>(resolve => { finish = resolve; });
      if (cmd === "library_stop") finish();
      return invoke(cmd, args);
    };
  });
  await app.getByRole("option", { name: /Bell/ }).click();
  const step = app.getByRole("button", { name: "Add Bell at step 4", exact: true });
  await step.press("Escape");
  await expect.poll(() => mock.calls("library_stop")).toHaveLength(1);
  await expect(step).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(app.getByRole("button", { name: "+ Add channel" })).toBeFocused();
  expect(await mock.calls("channel_add")).toEqual([]);
});

for (const notes of [false, true]) {
  test(`the waiting row returns focus after dismissal and placement ${notes ? "with maximized Notes" : "in the rack"}`, async ({ app, mock }) => {
    await openLibrary(app);
    const bell = app.getByRole("option", { name: /Bell/ });
    const add = app.getByRole("button", { name: "+ Add channel" });
    const kick = app.getByRole("button", { name: /^Kick Kick/ });
    const maximize = async () => {
      await app.keyboard.press("F7");
      await app.getByRole("button", { name: "Maximize notes" }).click();
      await expect(add).toHaveCount(0);
    };
    if (notes) await maximize();
    await bell.click();
    await app.getByRole("button", { name: "Put Bell back" }).press("Enter");
    await expect(notes ? kick : add).toBeFocused();
    const step = app.getByRole("button", { name: "Add Bell at step 3", exact: true });
    if (notes) {
      await bell.click();
      await step.press("Escape");
      await expect(kick).toBeFocused();
      await step.press("Escape");
      await expect(add).toBeFocused();
      await maximize();
    }
    await bell.click();
    await step.press("Enter");
    await expect(app.getByRole("button", { name: /^Bell Bell/ })).toBeFocused();
    expect(await mock.calls("channel_add")).toHaveLength(1);
  });
}

function receivesPointer(item: Element) {
  const box = item.getBoundingClientRect();
  return item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
}

test("every Add channel choice takes the pointer above the Playlist and a warning", async ({ app, mock }) => {
  const warning = app.locator(".toast.warn").filter({ hasText: "Wait for the current edit." });
  for (const [width, height] of [[1440, 900], [640, 400]]) {
    await app.setViewportSize({ width, height });
    if (width === 640) {
      await mock.eval("m => m.refuseNext('project_edit', 'Wait for the current edit.')");
      await app.getByRole("button", { name: "Mute Kick" }).click();
      await expect(warning).toBeVisible();
    }
    await app.getByRole("button", { name: "+ Add channel" }).click();
    const choices = app.getByRole("menu", { name: "Add channel" }).getByRole("menuitem");
    await expect(choices.first()).toBeFocused();
    for (const choice of await choices.all()) expect(await choice.evaluate(receivesPointer)).toBe(true);
    if (width === 640) await expect(warning).toBeVisible();
    await app.keyboard.press("Escape");
  }
});

test.describe("a compact rack with twelve channels", () => {
  const names = Array.from({ length: 12 }, (_, i) => "Kick " + (i + 1));
  test.use({ seed: { project: project(names), files: soundsFor(names) } });

  test("the last editor stays above the Playlist and the Add row as space returns", async ({ app }) => {
    await app.setViewportSize({ width: 900, height: 560 });
    await app.getByRole("button", { name: "Notes for Kick 12", exact: true }).click();
    // At the minimum height Notes cannot shrink and its resize handle is hidden.
    const editor = app.getByRole("region", { name: "Piano roll", exact: true });
    await expect(editor).toBeInViewport({ ratio: 1 });
    await expect.poll(() => editor.evaluate(item => {
      const box = item.getBoundingClientRect();
      return item.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 1));
    })).toBe(true);
    await app.setViewportSize({ width: 900, height: 880 });
    const handle = app.getByRole("separator", { name: "Notes height" });
    await expect(app.getByRole("button", { name: "+ Add channel" })).toBeVisible();
    await expect(handle).toBeInViewport({ ratio: 1 });
    await expect.poll(() => handle.evaluate(receivesPointer)).toBe(true);
  });
});

test("a held drag owns placement until release or a rescan", async ({ app, mock }) => {
  await app.clock.install();
  await openLibrary(app);
  await app.getByRole("option", { name: /Bell/ }).click();
  const waiting = app.getByRole("button", { name: "Add Bell at step 2", exact: true });
  await expect(waiting).toBeVisible();

  await dragToStep(app);
  const refresh = app.getByRole("button", { name: "Refresh folder" });
  await refresh.evaluate(button => (button as HTMLElement).click());
  await expect(app.locator(".sound-action")).toContainText(/folder.*again/i);
  await app.mouse.up();
  expect(await mock.calls("channel_add")).toHaveLength(0);
  expect(await mock.calls("audio_import")).toHaveLength(0);
  expect(await mock.eval("m => m.view().projectCanUndo")).toBe(false);

  await app.clock.runFor(5500);
  const message = app.locator(".sound-message");
  await expect(message).toBeHidden();
  await refresh.click();
  await app.waitForFunction(() => (window as unknown as Host).probe.searched === 3);
  await expect(message).toBeHidden();

  await dragToStep(app);
  await app.getByRole("button", { name: "Play", exact: true }).focus();
  await app.keyboard.press("Space");
  await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(true);
  await app.keyboard.press("Space");
  await expect.poll(() => mock.eval("m => m.state.transport.playing")).toBe(false);
  const focused = app.getByRole("button", { name: "Add Rim at step 2", exact: true });
  await focused.focus();
  await app.keyboard.press("Enter");
  await app.keyboard.press("Space");
  expect(await app.evaluate(() => (window as unknown as Host).probe.preparing)).toBe(false);
  await app.mouse.up();
  await expect.poll(async () => (await mock.view()).channels.map(c => c.name)).toEqual(["Kick", "Rim"]);
  const rim = (await mock.view()).channels[1].id;
  await expect.poll(async () => (await mock.view()).pattern.cells[rim].flatMap((v, i) => v === null ? [] : [i])).toEqual([3]);
  await waiting.press("Enter");
  await expect.poll(async () => (await mock.view()).channels.map(c => c.name)).toEqual(["Kick", "Rim", "Bell"]);
});

test.describe("Undo during a slow sound drop", () => {
  const button = (app: Page) => app.getByRole("button", { name: /^Undo:/ });
  test.beforeEach(async ({ app, mock }) => {
    await app.clock.install();
    await openLibrary(app, "prepare");
    await clickCell(app, 0, 0);
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][0]).not.toBeNull();
    await expect(button(app)).toBeEnabled();
  });

  for (const action of ["button", "shortcut"]) test(action + " cancels only the sound", async ({ app, mock }) => {
    await mock.eval("m => m.holdCommand('history_head')");
    await startBell(app);
    await expect(button(app)).toHaveAccessibleName(/Bell/);
    await mock.eval("m => m.releaseCommand('history_head')");
    if (action === "button") await button(app).click();
    else await app.keyboard.press("ControlOrMeta+z");
    const message = app.locator(".sound-message");
    await expect(message).toContainText(/Bell.*wasn’t added/);
    await ready(app);
    expect(await mock.calls("channel_add")).toHaveLength(0);
    expect(await mock.calls("step_history_head")).toHaveLength(0);
    expect(await mock.calls("arrangement_history")).toHaveLength(0);
    expect((await mock.view()).canRedo).toBe(false);
    expect((await mock.view()).pattern.cells["1"][0]).not.toBeNull();
    if (action === "button") {
      await button(app).focus();
      await app.clock.runFor(5500);
      await expect(message).toBeHidden();
    }
  });

  for (const release of ["before", "after"]) test("placement replies " + release + " the click finishes", async ({ app, mock }) => {
    await startBell(app);
    await mock.eval("m => m.holdCommand('channel_add')");
    await ready(app);
    await expect.poll(() => mock.calls("channel_add")).toHaveLength(1);
    const box = (await button(app).boundingBox())!;
    await app.mouse.move(box.x + 10, box.y + 10);
    await app.mouse.down();
    if (release === "after") await app.mouse.up();
    await mock.eval("m => m.releaseCommand('channel_add')");
    if (release === "before") {
      await expect.poll(async () => (await mock.view()).channels.length).toBe(2);
      await app.mouse.up();
    }
    await expect.poll(() => mock.calls("step_history_head")).toHaveLength(1);
    await expect.poll(async () => (await mock.view()).channels.length).toBe(1);
    expect((await mock.view()).pattern.cells["1"][0]).not.toBeNull();
  });

  test("Undo takes back a newer step and lets the sound arrive", async ({ app, mock }) => {
    await startBell(app);
    await clickCell(app, 0, 2);
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][2]).not.toBeNull();
    await expect(button(app)).not.toHaveAccessibleName(/Bell/);
    await button(app).click();
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][2]).toBeNull();
    await expect(button(app)).toHaveAccessibleName(/Bell/);
    await ready(app);
    await expect.poll(async () => (await mock.view()).channels.length).toBe(2);
    expect((await mock.view()).pattern.cells["1"][0]).not.toBeNull();
  });

  test("the first edit after a drop hides the sound during a held and refused history read", async ({ app, mock }) => {
    await startBell(app);
    const undo = app.getByRole("button", { name: /^Undo/ });
    await expect(undo).toHaveAccessibleName(/Bell/);
    const reads = async () => (await mock.calls("history_head")).length;
    const before = await reads();
    await mock.eval("m => m.holdCommand('history_head')");
    await clickCell(app, 0, 2);
    await expect.poll(reads).toBeGreaterThan(before);
    await expect(undo).not.toHaveAccessibleName(/Bell/);
    await expect(undo).toBeDisabled();
    await mock.eval("m => { m.refuseNext('history_head', 'offline'); m.releaseCommand('history_head'); }");
    await app.clock.runFor(160);
    await expect(undo).not.toHaveAccessibleName(/Bell/);
    await expect(undo).toBeDisabled();
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][2]).toBeNull();
    await ready(app);
    await expect.poll(async () => (await mock.view()).channels.length).toBe(2);
  });

  test("a newer native edit keeps the sound out of Undo through a slow or failed refresh", async ({ app, mock }) => {
    await startBell(app);
    await clickCell(app, 0, 2);
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][2]).not.toBeNull();
    await expect(button(app)).not.toHaveAccessibleName(/Bell/);
    const undo = app.getByRole("button", { name: /^Undo/ });
    await mock.eval("m => m.holdCommand('history_head')");
    await clickCell(app, 0, 3);
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][3]).not.toBeNull();
    await expect(undo).toBeDisabled();
    await mock.eval("m => m.releaseCommand('history_head')");
    await expect(button(app)).toBeEnabled();
    await mock.eval("m => m.refuseNext('history_head', 'offline')");
    await clickCell(app, 0, 4);
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][4]).not.toBeNull();
    await expect(undo).toBeDisabled();
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][4]).toBeNull();
    await ready(app);
    await expect.poll(async () => (await mock.view()).channels.length).toBe(2);
  });

  test("two shortcut presses cancel two waiting sounds newest first", async ({ app, mock }) => {
    await startBell(app);
    await app.getByRole("option", { name: /Rim/ }).click();
    await app.getByRole("listbox").press("Enter");
    await expect(button(app)).toHaveAccessibleName(/Rim/);
    const reads = async () => (await mock.calls("history_head")).length;
    const before = await reads();
    await mock.eval("m => m.holdCommand('history_head')");
    await app.keyboard.press("ControlOrMeta+z");
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(reads).toBe(before + 1);
    await mock.eval("m => m.releaseCommand('history_head')");
    await expect(app.locator(".sound-message")).toContainText(/Bell.*wasn’t added/);
    await ready(app);
    expect(await mock.calls("channel_add")).toHaveLength(0);
    expect((await mock.view()).pattern.cells["1"][0]).not.toBeNull();
  });

  test("redo restores the newer edit and undo exposes the same drop again", async ({ app, mock }) => {
    await startBell(app);
    await clickCell(app, 0, 2);
    const step = async () => (await mock.view()).pattern.cells["1"][2];
    await expect.poll(step).not.toBeNull();
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(step).toBeNull();
    await app.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(step).not.toBeNull();
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(step).toBeNull();
    await app.keyboard.press("ControlOrMeta+z");
    await expect(app.locator(".sound-message")).toContainText(/Bell.*wasn’t added/);
    expect((await mock.view()).pattern.cells["1"][0]).not.toBeNull();
  });

  test("a dialog opened during the Undo read protects the pending drop", async ({ app, mock }) => {
    await startBell(app);
    const reads = async () => (await mock.calls("history_head")).length;
    const before = await reads();
    await mock.eval("m => m.holdCommand('history_head')");
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(reads).toBe(before + 1);
    await app.keyboard.press("ControlOrMeta+o");
    await expect(app.getByRole("dialog")).toBeVisible();
    await mock.eval("m => m.releaseCommand('history_head')");
    await ready(app);
    await app.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.poll(async () => (await mock.view()).channels.length).toBe(2);
    expect((await mock.view()).pattern.cells["1"][0]).not.toBeNull();
  });

  test("two quick presses undo a newer step then cancel the drop", async ({ app, mock }) => {
    await startBell(app);
    await clickCell(app, 0, 2);
    await expect.poll(async () => (await mock.view()).pattern.cells["1"][2]).not.toBeNull();
    await mock.eval("m => m.holdCommand('arrangement_history')");
    await app.keyboard.press("ControlOrMeta+z");
    await app.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => mock.calls("arrangement_history")).toHaveLength(1);
    await mock.eval("m => m.releaseCommand('arrangement_history')");
    await expect(app.locator(".sound-message")).toContainText(/Bell.*wasn’t added/);
    await ready(app);
    expect(await mock.calls("channel_add")).toHaveLength(0);
    expect((await mock.view()).pattern.cells["1"][0]).not.toBeNull();
    expect((await mock.view()).pattern.cells["1"][2]).toBeNull();
  });
});

test("a piano-roll note still in flight at the drop belongs before the sound", async ({ app, mock }) => {
  await openLibrary(app, "prepare");
  await openRoll(app);
  await mock.eval("m => m.holdCommand('notes_edit')");
  const point = await at(app, 800, 60);
  await app.mouse.click(point.x, point.y);
  await expect.poll(() => mock.calls("notes_edit")).toHaveLength(1);
  await startBell(app);
  await mock.eval("m => m.releaseCommand('notes_edit')");
  await expect.poll(() => sessionNotes(mock)).toHaveLength(1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(app.locator(".sound-message")).toContainText(/Bell.*wasn’t added/);
  expect(await sessionNotes(mock)).toHaveLength(1);
});

async function dragToKick(app: Page, name = "Bell") {
  const box = (await app.getByRole("button", { name: /^Kick Kick/ }).boundingBox())!;
  await app.getByRole("option", { name, exact: false }).hover();
  await app.mouse.down();
  await app.mouse.move(box.x + box.width / 2, box.y + box.height * 0.7, { steps: 8 });
  await expect(app.locator(".sound-message")).toHaveText("Swap the sound of Kick");
}

async function swapFromMenu(app: Page) {
  await app.getByRole("button", { name: /^Kick Kick/ }).press("Shift+F10");
  const swap = app.getByRole("menuitem", { name: "Use waiting sound" });
  await app.keyboard.press("ArrowDown");
  await expect(swap).toBeFocused();
  await app.keyboard.press("Enter");
}

test("a sampler plate swaps in place and one Undo restores the previous sound", async ({ app, mock }) => {
  await openLibrary(app);
  await clickCell(app, 0, 2);
  await expect.poll(async () => (await mock.view()).pattern.cells["1"][2]).not.toBeNull();
  const before = await mock.view();
  await dragToKick(app);
  await expect(app.getByRole("group", { name: "Waiting sound" })).toHaveCount(0);
  await app.mouse.up();
  await expect(app.locator(".sound-message")).toHaveText("Swapped the sound of Kick.");
  await expect(app.getByRole("button", { name: /^Kick Bell/ })).toBeVisible();
  expect(await mock.calls("channel_add")).toHaveLength(0);
  expect((await mock.view()).pattern.cells).toEqual(before.pattern.cells);
  await app.getByRole("button", { name: /^Undo:/ }).click();
  await expect(app.getByRole("button", { name: /^Kick Kick/ })).toBeVisible();
  expect((await mock.view()).pattern.cells).toEqual(before.pattern.cells);
});

test("declining a slice swap keeps the pick and Undo outside the question", async ({ app, mock }) => {
  await openLibrary(app);
  await clickCell(app, 0, 1);
  await expect.poll(async () => (await mock.view()).pattern.cells["1"][1]).not.toBeNull();
  await app.evaluate(() => { (window as unknown as Host).probe.sliceNotes = 2; });
  await app.getByRole("option", { name: /Bell/ }).click();
  await expect(app.getByRole("button", { name: "Put Bell back" })).toBeVisible();
  await swapFromMenu(app);
  const question = app.getByRole("dialog", { name: "Swap the sound of Kick?" });
  await expect(question).toBeVisible();
  await app.keyboard.press("ControlOrMeta+z");
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toHaveCount(0);
  expect((await mock.view()).pattern.cells["1"][1]).not.toBeNull();
  expect(await mock.calls("channel_set_sample")).toHaveLength(0);
  await expect(app.getByRole("button", { name: "Put Bell back" })).toBeVisible();
  await swapFromMenu(app);
  await question.getByRole("button", { name: "Swap sound" }).click();
  await expect(app.getByRole("button", { name: /^Kick Bell/ })).toBeVisible();
  await expect(app.getByRole("button", { name: "Put Bell back" })).toHaveCount(0);
  expect(await mock.calls("channel_set_sample")).toHaveLength(1);
});

test("a relink while the slice question is open leaves the new file in place", async ({ app, mock }) => {
  await openLibrary(app);
  await app.evaluate(() => { (window as unknown as Host).probe.sliceNotes = 1; });
  await dragToKick(app);
  await app.mouse.up();
  const swap = app.getByRole("button", { name: "Swap sound", exact: true });
  await expect(swap).toBeVisible();
  await app.evaluate(() => (window as unknown as Host).__TAURI_INTERNALS__.invoke("channel_set_sample",
    { channel: 1, generation: 0, path: "/qa/sounds/Rim.wav" }));
  await swap.click();
  await expect(app.locator(".sound-message")).toContainText("That sampler changed");
  expect(await mock.eval("m => m.view().channels[0].sampleName")).toBe("Rim.wav");
  expect(await mock.calls("channel_set_sample")).toHaveLength(1);
  expect(await mock.calls("channel_add")).toHaveLength(0);
});

test("Escape cancels the outlined swap before release", async ({ app, mock }) => {
  await openLibrary(app);
  await dragToKick(app);
  await app.keyboard.press("Escape");
  await app.mouse.up();
  await expect(app.locator(".sound-message")).toHaveCount(0);
  expect(await mock.calls("channel_set_sample")).toHaveLength(0);
  expect(await mock.calls("channel_add")).toHaveLength(0);
});

test("relinking an outlined plate before release never appends or overwrites it", async ({ app, mock }) => {
  await openLibrary(app);
  await dragToKick(app);
  await app.evaluate(() => (window as unknown as Host).__TAURI_INTERNALS__.invoke("channel_set_sample",
    { channel: 1, generation: 0, path: "/qa/sounds/Rim.wav" }));
  await mock.emit("notes-changed", 2);
  await expect(app.getByRole("button", { name: /^Kick Rim/ })).toBeVisible();
  await app.mouse.up();
  await expect(app.locator(".sound-message")).toContainText("That sampler changed");
  expect(await mock.calls("channel_set_sample")).toHaveLength(1);
  expect(await mock.calls("channel_add")).toHaveLength(0);
});

test.describe("other rack targets", () => {
  const song = project(["Lost", "Lead"]);
  song.channels[0].embedded = false;
  Object.assign(song.channels[1], { kind: "synth", sample: null, preset: "808 Glide", synth: presetValues("808 Glide") });
  test.use({ seed: { project: song, files: soundsFor(["Bell"]) } });

  test("a missing sampler accepts a swap and a synth name appends", async ({ app, mock }) => {
    await openLibrary(app);
    for (const name of [/^Lost Missing/, /^Lead /]) {
      const box = (await app.getByRole("button", { name }).boundingBox())!;
      await app.getByRole("option", { name: /Bell/ }).hover();
      await app.mouse.down();
      await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
      await app.mouse.up();
      if (name.test("Lost Missing")) await expect(app.getByRole("button", { name: /^Lost Bell/ })).toBeVisible();
    }
    await expect.poll(async () => (await mock.view()).channels.map(c => c.name)).toEqual(["Lost", "Lead", "Bell"]);
    expect(await mock.calls("channel_set_sample")).toHaveLength(1);
    expect(await mock.calls("channel_add")).toHaveLength(1);
  });
});

test("two swaps queued on Kick during preparation land in order with separate Undo steps", async ({ app, mock }) => {
  await openLibrary(app, "prepare");
  await dragToKick(app);
  await app.mouse.up();
  await app.waitForFunction(() => (window as unknown as Host).probe.preparing);
  await dragToKick(app, "Rim");
  await app.mouse.up();
  await app.evaluate(() => (window as unknown as Host).probe.release?.());
  await expect(app.getByRole("button", { name: /^Kick Rim/ })).toBeVisible();
  expect((await mock.calls("channel_set_sample")).map(c => c.args.path)).toEqual([bell, "/qa/sounds/Rim.wav"]);
  for (const name of [/^Kick Bell/, /^Kick Kick/]) {
    await app.getByRole("button", { name: /^Undo:/ }).click();
    await expect(app.getByRole("button", { name })).toBeVisible();
  }
});

for (const relink of [false, true]) {
  test("a held swap follows the first receipt" + (relink ? " but stops at a relink" : " through release"), async ({ app, mock }) => {
    await openLibrary(app);
    // Pause after send. A held drag would keep an unsent sound outside the queue.
    await mock.eval("m => m.holdCommand('channel_set_sample')");
    await dragToKick(app);
    await app.mouse.up();
    await expect.poll(() => mock.calls("channel_set_sample")).toHaveLength(1);
    await app.getByRole("option", { name: /Rim/ }).click();
    await dragToKick(app, "Rim");
    await mock.eval("m => m.releaseCommand('channel_set_sample')");
    const plate = app.getByRole("button", { name: /^Kick Bell/ });
    await expect(plate).toBeVisible();
    if (relink) {
      const box = (await plate.boundingBox())!;
      await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await expect(app.locator(".sound-message")).toHaveText("Swap the sound of Kick");
      await app.evaluate(() => (window as unknown as Host).__TAURI_INTERNALS__.invoke("channel_set_sample",
        { channel: 1, generation: 0, path: "/qa/sounds/Hat.wav" }));
      await mock.emit("notes-changed", 2);
      await expect(app.getByRole("button", { name: /^Kick Hat/ })).toBeVisible();
    }
    await app.mouse.up();
    if (relink) {
      await expect(app.locator(".sound-message")).toContainText("That sampler changed");
      await expect(app.getByRole("button", { name: "Put Rim back" })).toBeVisible();
      expect(await mock.eval("m => m.view().channels[0].sampleName")).toBe("Hat.wav");
    } else {
      await expect(app.getByRole("button", { name: /^Kick Rim/ })).toBeVisible();
    }
    expect(await mock.calls("channel_set_sample")).toHaveLength(2);
    expect(await mock.calls("channel_add")).toHaveLength(0);
  });
}

test("Open retires an unanswered slice question without swapping the new project's sampler", async ({ app, mock }) => {
  await openLibrary(app);
  await app.evaluate(() => { (window as unknown as Host).probe.sliceNotes = 1; });
  await dragToKick(app);
  await app.mouse.up();
  const question = app.getByRole("dialog", { name: "Swap the sound of Kick?" });
  await expect(question).toBeVisible();
  await mock.eval("m => m.queueDialog(" + JSON.stringify(nextProject) + ")");
  // A modal blocks ordinary shortcuts. Deliver the project menu action directly.
  await app.locator(".project-name").dispatchEvent("click");
  await app.getByRole("menuitem", { name: /^Open/, includeHidden: true }).dispatchEvent("click");
  await expect.poll(async () => (await mock.view()).channels[0].name).toBe("Hat");
  await expect(question).toHaveCount(0);
  expect(await mock.calls("channel_set_sample")).toHaveLength(0);
});

test.describe("swap preflight with the empty library mock", () => {
  test.use({ seed: { project: project(Array(256).fill("Kick")), files: soundsFor(["Kick"]) } });
  test("a full rack still checks the sampler revision and folder", async ({ mockPage }) => {
    const reasons = await mockPage.evaluate(async () => {
      const { invoke } = (window as unknown as Host).__TAURI_INTERNALS__;
      const view = await invoke("project_view") as ProjectView;
      const row = view.channels[0];
      const prepare = (sampleRevision: string) => invoke("library_prepare_placement", { request: {
        generation: view.generation, root: 1, revision: "1", id: "1".repeat(32),
        destination: { kind: "swap", channel: row.id, sampleRevision, confirmed: 0 },
      } }).catch(reason => reason);
      return [await prepare("stale"), await prepare(row.sampleRevision!)];
    });
    expect(reasons).toEqual([{ kind: "samplerChanged" }, { kind: "library", reason: "unknownFolder" }]);
  });
});

for (const action of ["shortcut", "button"]) test("a sound notice survives Undo of a step via " + action, async ({ app, mock }) => {
  await app.clock.install();
  await openLibrary(app);
  await startBell(app);
  const added = app.locator(".sound-message").filter({ hasText: "Added Bell" });
  await expect(added).toBeVisible();
  const channels = async () => (await mock.view()).channels.map(c => c.name);
  const step = async () => (await mock.view()).pattern.cells["1"][2];
  const undo = async () => {
    if (action === "shortcut") await app.keyboard.press("ControlOrMeta+z");
    else await app.getByRole("button", { name: /^Undo:/ }).click();
  };
  await clickCell(app, 0, 2);
  await expect.poll(step).not.toBeNull();
  await undo();
  await expect.poll(step).toBeNull();
  await expect(app.getByRole("button", { name: /^Undo:.*Bell/ })).toBeEnabled();
  expect(await channels()).toEqual(["Kick", "Bell"]);
  await expect(added).toBeVisible();
  await undo();
  await expect.poll(channels).toEqual(["Kick"]);
  await expect(added).toHaveCount(0);
});

test("the first outside click plays a waiting step or a freshly added row only", async ({ app, mock }) => {
  await app.setViewportSize({ width: 900, height: 620 });
  const sounds = app.getByRole("button", { name: "Sounds", exact: true });
  const panel = app.getByRole("complementary", { name: "Sound browser" });
  const channels = async () => (await mock.view()).channels.map(c => c.name);
  const cell = async (row: number, step: number) => {
    const box = (await grid(app).boundingBox())!;
    const p = (await gridCells(app))(row, step);
    await app.mouse.click(box.x + p.x, box.y + p.y);
  };
  await sounds.click();
  await openLibrary(app);
  await app.getByRole("option", { name: /Bell/ }).click();
  const waiting = app.getByRole("button", { name: "Add Bell at step 5", exact: true });
  const box = (await waiting.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await app.mouse.move(x, y);
  await app.mouse.down();
  await app.mouse.move(x + box.width + 6, y);
  await app.mouse.up();
  await expect(panel).toBeHidden();
  expect(await mock.calls("channel_add")).toHaveLength(0);
  await sounds.click();
  await app.mouse.click(x, y);
  await expect(panel).toBeHidden();
  await expect.poll(channels).toEqual(["Kick", "Bell"]);
  expect((await mock.view()).pattern.cells["2"][4]).not.toBeNull();
  expect(await mock.calls("channel_add")).toHaveLength(1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(channels).toEqual(["Kick"]);

  await sounds.click();
  await app.getByRole("option", { name: /Rim/ }).click();
  await app.getByRole("button", { name: "Add to rack" }).click();
  await expect.poll(channels).toEqual(["Kick", "Rim"]);
  const rim = (await mock.view()).channels[1].id;
  await cell(1, 8);
  await expect(panel).toBeHidden();
  await expect.poll(async () => (await mock.view()).pattern.cells[rim][8]).not.toBeNull();
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await mock.view()).pattern.cells[rim][8]).toBeNull();
  expect(await channels()).toEqual(["Kick", "Rim"]);

  const edits = (await mock.calls("project_edit")).length;
  await sounds.click();
  await cell(1, 8);
  await expect(panel).toBeHidden();
  await sounds.click();
  const knob = (await app.getByRole("slider", { name: "Kick pan" }).boundingBox())!;
  const overlay = (await panel.boundingBox())!;
  expect(knob.x + 8).toBeGreaterThan(overlay.x + overlay.width);
  await app.mouse.move(knob.x + 8, knob.y + 8);
  await app.mouse.down();
  await app.mouse.move(knob.x + 8, knob.y - 35, { steps: 4 });
  await app.mouse.up();
  await expect(panel).toBeHidden();
  await sounds.click();
  const playlist = (await app.getByRole("application", { name: "Playlist clips" }).boundingBox())!;
  await app.mouse.click(playlist.x + 440, playlist.y + 32);
  await expect(panel).toBeHidden();
  await expect(app.getByRole("button", { name: /^Undo:.*Rim/ })).toBeEnabled();
  expect(await mock.calls("arrangement_edit")).toHaveLength(0);
  expect(await mock.calls("project_edit")).toHaveLength(edits);
});

test("the panel dismisses a filled step and a double click on a fresh step adds only one hit", async ({ app, mock }) => {
  await app.setViewportSize({ width: 900, height: 620 });
  const sounds = app.getByRole("button", { name: "Sounds", exact: true });
  const panel = app.getByRole("complementary", { name: "Sound browser" });
  const add = async (name: string) => {
    await app.getByRole("option", { name }).click();
    await app.getByRole("button", { name: "Add to rack" }).click();
    await expect.poll(async () => (await mock.view()).channels.at(-1)?.name).toBe(name);
    return (await mock.view()).channels.at(-1)!.id;
  };
  await sounds.click();
  await openLibrary(app);
  const bell = await add("Bell");
  // A step can arrive while the panel stays open, for example from recording.
  await mock.eval("m => m.addNote({ channel:" + bell + ", tick:960, key:60, length:240, velocity:0.8 })");
  await expect.poll(async () => (await mock.view()).pattern.cells[bell][4]).not.toBeNull();
  const point = async (row: number, step: number) => {
    const box = (await grid(app).boundingBox())!;
    const p = (await gridCells(app))(row, step);
    return { x: box.x + p.x, y: box.y + p.y };
  };
  const full = await point(1, 4);
  await app.mouse.click(full.x, full.y);
  await expect(panel).toBeHidden();
  expect(await mock.calls("project_edit")).toHaveLength(0);
  expect((await mock.view()).pattern.cells[bell][4]).not.toBeNull();

  await sounds.click();
  const rim = await add("Rim");
  const empty = await point(2, 8);
  await app.mouse.dblclick(empty.x, empty.y);
  await expect(panel).toBeHidden();
  await expect(app.getByRole("button", { name: /^Undo:.*Rim.*step 9/ })).toBeEnabled();
  expect(await mock.calls("project_edit")).toHaveLength(1);
  expect((await mock.view()).pattern.cells[rim][8]).not.toBeNull();
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await mock.view()).pattern.cells[rim][8]).toBeNull();
  expect((await mock.view()).channels.at(-1)?.id).toBe(rim);
});

test("a placement refusal is visible while the waiting step keeps keyboard focus", async ({ app }) => {
  await openLibrary(app);
  await app.evaluate(() => {
    const shell = (window as unknown as Host).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    shell.invoke = async (cmd, args) => {
      if (cmd === "library_prepare_placement") throw { kind: "refused", message: "Couldn’t add Bell. Try again." };
      return invoke(cmd, args);
    };
  });
  await app.getByRole("option", { name: /Bell/ }).click();
  const step = app.getByRole("button", { name: "Add Bell at step 5", exact: true });
  await step.press("Enter");
  await expect(step).toBeFocused();
  await expect(app.locator(".sound-message")).toBeVisible();
});

test("time behind a focused waiting step does not expire a placement notice", async ({ app }) => {
  await app.clock.install();
  await openLibrary(app);
  await startBell(app);
  const notice = app.locator(".sound-message");
  await expect(notice).toBeVisible();
  await app.getByRole("option", { name: /Rim/ }).click();
  await app.getByRole("button", { name: "Add Rim at step 5", exact: true }).focus();
  await expect(notice).toBeHidden();
  await app.clock.runFor(5500);
  await app.getByRole("textbox", { name: "Search sounds" }).focus();
  await expect(notice).toBeVisible();
  await app.clock.runFor(5500);
  await expect(notice).toHaveCount(0);
});

test("Clear filters restores the sounds and keyboard without placing the waiting sound", async ({ app, mock }) => {
  await openLibrary(app);
  const search = app.getByRole("textbox", { name: "Search sounds" });
  await app.getByRole("option", { name: /Bell/ }).click();
  await app.getByRole("button", { name: "Voices" }).click();
  await search.fill("unknown");
  const clear = app.getByRole("button", { name: "Clear filters" });
  await clear.press("Enter");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(app.getByRole("option", { name: /Rim/ })).toBeVisible();
  await expect(app.getByRole("option", { name: /Bell/ })).toBeVisible();
  expect((await mock.view()).channels).toHaveLength(1);
});
