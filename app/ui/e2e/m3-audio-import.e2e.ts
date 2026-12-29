import { observeNativeChange, patternChip } from "./patternHelpers";
import type { Locator, Page } from "@playwright/test";
import type { ProjectView } from "../src/api/project";
import type { ArrangementPage } from "../src/api/arrangement";
import { colourDistance, expect, generatedWav, pixelsAt, project, soundsFor, test, type Mock } from "./fixture";

const audio = "/qa/audio/Break.Take.2.wav";
const saved = "/qa/projects/Finder take.grooviq";
const sourceRate = 8000;
const sourceFrames = 1600;
const bytes = generatedWav({ rate: sourceRate, samples: Array.from({ length: sourceFrames }, () => [-8192, 8192] as const) });
const tracks = [{ id: 2, name: "Audio A", color: 1, mute: false }, { id: 3, name: "Audio B", color: 2, mute: false }];
const scene = project(["Kick"], {}, { nextId: 4, arrangement: { tracks, clips: [], audioAssets: [], loopRegion: null } });
const selectName = "Selected playlist clip";
const clipPicker = (playlist: Locator) => playlist.getByRole("button", { name: /^Selected playlist clip:/ });
const clipOption = (playlist: Locator, name: string) => playlist.getByRole("listbox", { name: selectName }).getByRole("option", { name, exact: true });

async function expectClipOption(playlist: Locator, name: string) {
  await expect(playlist.getByRole("status")).toHaveText("1 clips");
  await clipPicker(playlist).click();
  const option = clipOption(playlist, name);
  await expect(option).toHaveCount(1);
  await expect(option).toBeVisible();
  await playlist.page().keyboard.press("Escape");
}

test.use({ deviceScaleFactor: 1, seed: { project: scene, files: soundsFor(["Kick"]), audioLog: [] } });

function ipc<T>(app: Page, command: string, args: Record<string, unknown> = {}): Promise<T> {
  return app.evaluate(({ command, args }) => {
    const shell = window as unknown as { __TAURI_INTERNALS__: { invoke(cmd: string, args: Record<string, unknown>): Promise<unknown> } };
    return shell.__TAURI_INTERNALS__.invoke(command, args);
  }, { command, args }) as Promise<T>;
}

const arrangement = (app: Page) => ipc<ArrangementPage>(app, "arrangement_view", { offset: 0, limit: 256 });
const call = (cmd: string, args: Record<string, unknown> = {}) => ({ cmd, args });
const waveform = (generation: number, asset: number, request: number) =>
  call("arrangement_waveform", { generation, asset, request, start: 0, end: sourceFrames, bins: 13 });

const playback = (cmd: string, args: Record<string, unknown>) =>
  cmd === "transport_play" || cmd === "synth_note" ||
  (["channel_note", "test_tone", "channel_preview"].includes(cmd) && args.on === true);
const editCommands = ["audio_import", "audio_relink", "audio_cancel", "audio_cancel_ticket", "arrangement_edit",
  "arrangement_waveform", "arrangement_history", "channel_add", "project_save", "project_save_as", "project_open", "project_new"];

// Native refuses an import or relink without a ticket (#629), and the UI picks a fresh random
// one per call: require its range, then compare every other argument exactly.
function withoutTicket(cmd: string, args: Record<string, unknown>) {
  if (cmd !== "audio_import" && cmd !== "audio_relink") return args;
  const { ticket, ...rest } = args;
  expect(Number.isSafeInteger(ticket) && (ticket as number) > 0).toBe(true);
  return rest;
}

async function edits(mock: Mock) {
  return (await mock.calls()).filter(({ cmd }) => editCommands.includes(cmd)).map(({ cmd, args }) => ({ cmd, args: withoutTicket(cmd, args) }));
}

async function displayedFrames(app: Page) {
  await app.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test.afterEach(async ({ app, mock }) => {
  await displayedFrames(app);
  expect((await mock.calls()).filter(({ cmd, args }) => playback(cmd, args))).toEqual([]);
});

async function openPlaylist(app: Page, mock: Mock) {
  await expect(patternChip(app)).toHaveAttribute("aria-busy", "false");
  await app.keyboard.press("F5");
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  const canvas = playlist.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  // The rack and playlist register separate webview listeners; both must receive the drop.
  await expect.poll(async () => (await mock.calls("plugin:event|listen")).filter(({ args }) =>
    args.event === "tauri://drag-leave").length).toBe(2);
  const box = await canvas.boundingBox();
  if (!box || box.width < 320 || box.height < 128) throw new Error("Playlist tracks are not within the canvas");
  return { playlist, canvas, box, point: { x: box.x + 60, y: box.y + 32 } };
}

const importCall = (stamp: { generation: number; revision: number }, path = audio, track = 2, startTick = 960, name = "Break.Take.2") =>
  call("audio_import", { ...stamp, path, track, startTick, name });

async function emitDrop(mock: Mock, paths: string[], position: { x: number; y: number }) {
  const drop = JSON.stringify({ paths, position });
  await mock.eval(`m => {
    m.emit("tauri://drag-enter", ${drop});
    m.emit("tauri://drag-over", ${JSON.stringify({ position })});
    m.emit("tauri://drag-drop", ${drop});
  }`);
}

const dropMessages = (app: Page) => app.getByRole("status", { name: "Messages" });
const importArgs = async (mock: Mock) => (await mock.calls("audio_import")).map(({ args }) => withoutTicket("audio_import", args));

test("drops one snapped edit, renders a waveform, and saves and reopens it", async ({ app, mock }) => {
  const { playlist, canvas, point } = await openPlaylist(app, mock);
  const droppedOption = "Break.Take.2 · Track 1 · 960 ticks";
  const { generation, revision } = await arrangement(app);
  // Below the empty hint, which goes away during the drag.
  const insertion = [{ x: 49, y: 55 }, { x: 56, y: 55 }];
  const background = await pixelsAt(app, canvas, insertion);
  const dpr = await app.evaluate(() => devicePixelRatio);
  const position = { x: point.x * dpr, y: point.y * dpr };
  await mock.eval(`m => {
    m.emit("tauri://drag-enter", { paths: [${JSON.stringify(audio)}], position: { x: 1, y: 1 } });
    m.emit("tauri://drag-over", { position: ${JSON.stringify(position)} });
  }`);
  await expect.poll(async () => colourDistance((await pixelsAt(app, canvas, insertion))[0], background[0])).toBeGreaterThan(10);
  expect((await pixelsAt(app, canvas, insertion))[1]).toEqual(background[1]);
  expect(await edits(mock)).toEqual([]);
  await mock.eval('m => m.emit("tauri://drag-leave", null)');
  await expect.poll(() => pixelsAt(app, canvas, insertion)).toEqual(background);
  await mock.dropAudio(audio, point, bytes);
  await expect(clipPicker(playlist)).toHaveAccessibleName(`${selectName}: ${droppedOption}`);
  await expectClipOption(playlist, droppedOption);
  await expect.poll(() => edits(mock)).toEqual([importCall({ generation, revision }), waveform(generation, 4, 1)]);
  await expect.poll(async () => (await pixelsAt(app, canvas, insertion))[1]).not.toEqual(background[1]);
  const peakPixels = await pixelsAt(app, canvas, [{ x: 56, y: 39 }, { x: 56, y: 43 }]);
  expect(peakPixels[0]).not.toEqual(peakPixels[1]);
  await mock.eval(`m => m.queueDialog(${JSON.stringify(saved)}, ${JSON.stringify(saved)})`);
  await app.keyboard.press("ControlOrMeta+s");
  await expect.poll(async () => (await mock.view()).path).toBe(saved);
  await app.keyboard.press("ControlOrMeta+o");
  await expect.poll(async () => (await mock.view()).generation).toBe(generation + 1);
  await expectClipOption(playlist, droppedOption);
  const reopened = await arrangement(app);
  expect(reopened.audioAssets[0]).toMatchObject({ id: 4, sample: { file: "samples/2-Break.Take.2.wav" } });
  expect(reopened.warnings).toEqual([]);
  await displayedFrames(app);
  expect(await edits(mock)).toEqual([
    importCall({ generation, revision }), waveform(generation, 4, 1),
    call("project_save_as", { path: saved }), call("project_open", { path: saved }), waveform(generation + 1, 4, 2),
  ]);
});

test.describe("audio drop placement", () => {
  const obstacle = { id: 4, track: 2, name: "Later pattern", startTick: 1920, muted: true,
    content: { type: "pattern" as const, pattern: 0, offsetTick: 0, lengthTicks: 3840 } };
  const occupied = { ...scene, bpm: 120, nextId: 5, arrangement: { ...scene.arrangement!, clips: [obstacle] } };
  test.use({ seed: { project: occupied, files: soundsFor(["Kick"]) } });

  for (const frames of [4000, 4001]) {
    test(`uses the full ${frames}-frame span at a later clip boundary`, async ({ app, mock }) => {
      const { playlist, point, canvas } = await openPlaylist(app, mock);
      const before = await arrangement(app);
      const wav = generatedWav({ rate: sourceRate, samples: Array.from({ length: frames }, () => [8192, -8192] as const) });
      await mock.dropAudio(audio, point, wav);
      const moved = frames > 4000;
      await expect(clipPicker(playlist)).toHaveAccessibleName(new RegExp(`Track ${moved ? 2 : 1} · 960 ticks$`));
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      if (moved) await expect(playlist.getByRole("status")).toHaveText("No room on Audio A. Placed on Audio B.");
      const placed = await arrangement(app);
      expect(placed.clips).toMatchObject([obstacle, {
        track: moved ? 3 : 2, startTick: 960, content: { type: "audio", sourceStart: 0, sourceEnd: frames },
      }]);
      expect(placed.tracks).toEqual(before.tracks);
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => (await arrangement(app)).clips).toEqual(before.clips);
    });
  }

  for (const count of [12, 256]) test.describe(`all ${count} rows occupied`, () => {
    const rows = Array.from({ length: count }, (_, i) => ({ ...tracks[0], id: 2 + i, name: `Row ${i + 1}` }));
    const busy = rows.map((row, i) => ({ ...obstacle, id: 2 + count + i, track: row.id }));
    const seeded = { ...occupied, nextId: 2 + count * 2, arrangement: { ...occupied.arrangement, tracks: rows, clips: busy } };
    test.use({ seed: { project: seeded, files: soundsFor(["Kick"]) } });

    test("appends and reveals one track or refuses without changing the project", async ({ app, mock }) => {
      const { playlist, point, canvas } = await openPlaylist(app, mock);
      const before = await arrangement(app);
      const wav = generatedWav({ rate: sourceRate, samples: Array.from({ length: 8000 }, () => [100, 100] as const) });
      await mock.dropAudio(audio, point, wav);
      if (count === 256) {
        await expect(playlist.getByRole("alert")).toContainText("256 tracks");
        expect(await arrangement(app)).toEqual(before);
        expect((await ipc<ProjectView>(app, "project_view")).projectCanUndo).toBe(false);
        await expect(clipPicker(playlist)).toHaveAccessibleName("Selected playlist clip: None");
        return;
      }
      await expect(clipPicker(playlist)).toHaveAccessibleName(/Track 13 · 960 ticks$/);
      await expect(playlist.getByRole("status")).toHaveText("No room on Row 1. Placed on Track 13.");
      await expect(playlist.getByText("Track 13", { exact: true })).toBeInViewport();
      const placed = await arrangement(app);
      expect(placed.tracks).toHaveLength(count + 1);
      expect(placed.clips.at(-1)?.track).toBe(placed.tracks[count].id);
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => arrangement(app)).toMatchObject({ tracks: before.tracks, clips: before.clips, audioAssets: [] });
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      await app.keyboard.press("ControlOrMeta+Shift+z");
      await expect.poll(() => arrangement(app)).toMatchObject({ tracks: placed.tracks, clips: placed.clips, audioAssets: placed.audioAssets });
    });
  });
});

test("a drop waiting for a volume edit starts decoding at the accepted revision", async ({ app, mock }) => {
  const { point, canvas } = await openPlaylist(app, mock);
  const before = await arrangement(app);
  await mock.eval("m => m.holdCommand('project_edit')");
  try {
    await app.getByRole("slider", { name: "Kick volume", exact: true }).press("ArrowDown");
    await expect.poll(() => mock.calls("project_edit")).toHaveLength(1);
    await mock.dropAudio(audio, point, bytes);
    await expect(canvas).toHaveAttribute("aria-disabled", "true");
    expect(await importArgs(mock)).toHaveLength(0);
  } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  expect(await importArgs(mock)).toMatchObject([{ revision: before.revision + 1 }]);
  expect((await arrangement(app)).clips).toMatchObject([{ startTick: 960, track: 2 }]);
});

test("the clip picker uses an outer keyboard focus ring", async ({ app, mock }) => {
  const { playlist, canvas } = await openPlaylist(app, mock);
  const trigger = clipPicker(playlist);
  const popup = playlist.getByRole("listbox", { name: selectName });

  await playlist.getByRole("group", { name: "Playlist loop ruler" }).focus();
  await app.keyboard.press("Tab");
  await expect(canvas).toBeFocused();
  await expect(canvas).toHaveCSS("outline-offset", "-2px");
  await app.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  await expect.soft(trigger).toHaveCSS("outline-offset", "2px");
  await expect(trigger).toHaveCSS("outline-style", "solid");

  await app.keyboard.press("Enter");
  await expect(popup).toBeFocused();
  await expect.soft(popup).toHaveCSS("outline-offset", "2px");
  await expect(popup).toHaveCSS("outline-style", "solid");
  await app.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(popup).toBeHidden();
  expect(await edits(mock)).toEqual([]);
});

for (const stage of ["file read", "publication"] as const) {
  test(`an audio drop survives a rack volume edit during ${stage}`, async ({ app, mock }) => {
    const { point, canvas } = await openPlaylist(app, mock);
    const before = await arrangement(app);
    const volume = app.getByRole("slider", { name: "Kick volume", exact: true });
    const initial = (await mock.view()).channels[0].volume;
    if (stage === "file read") await mock.holdAudioRead(audio);
    else await mock.holdAudio(audio, "publication");
    try {
      await mock.dropAudio(audio, point, bytes);
      await expect.poll(() => importArgs(mock)).toHaveLength(1);
      expect((await arrangement(app)).pendingRequests).toHaveLength(stage === "file read" ? 0 : 1);
      await volume.press("ArrowDown");
      await expect.poll(async () => (await mock.view()).channels[0].volume).toBeLessThan(initial);
      expect((await arrangement(app)).revision).toBe(before.revision + 1);
    } finally {
      if (stage === "file read") await mock.releaseAudioRead(audio);
      else await mock.releaseAudio(audio);
    }
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    expect(await arrangement(app)).toMatchObject({
      revision: before.revision + 2, pendingRequests: [], clips: [{ track: 2, startTick: 960 }],
    });
    expect((await mock.view()).channels[0].volume).toBeLessThan(initial);
    expect(await importArgs(mock)).toHaveLength(1);
  });
}

test("Undo during a held drop still leaves the rack volume change available for Redo", async ({ app, mock }) => {
  const { point } = await openPlaylist(app, mock);
  const initial = (await mock.view()).channels[0].volume;
  await app.getByRole("slider", { name: "Kick volume", exact: true }).press("ArrowDown");
  await expect.poll(async () => (await mock.view()).channels[0].volume).toBeLessThan(initial);
  const lowered = (await mock.view()).channels[0].volume;
  await mock.holdAudio(audio, "publication");
  try {
    await mock.dropAudio(audio, point, bytes);
    await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
    const { generation, revision } = await arrangement(app);
    expect(await ipc(app, "arrangement_history", { generation, revision, undo: true })).toMatchObject({ status: "applied" });
    expect((await mock.view()).channels[0].volume).toBe(initial);
  } finally { await mock.releaseAudio(audio); }
  await expect.poll(async () => (await arrangement(app)).pendingRequests).toEqual([]);
  const { generation, revision, clips } = await arrangement(app);
  expect(clips).toEqual([]);
  expect(await ipc(app, "arrangement_history", { generation, revision, undo: false })).toMatchObject({ status: "applied" });
  expect((await mock.view()).channels[0].volume).toBe(lowered);
});

test("note Undo blocks a held drop, but its history cannot block a drop after Open", async ({ app, mock }) => {
  const { point } = await openPlaylist(app, mock);
  const addNote = async () => {
    const { generation, pattern, notesRevision } = await ipc<ProjectView>(app, "project_view");
    await ipc(app, "notes_edit", { edit: {
      generation, patternId: pattern.id, baseRevision: notesRevision,
      add: [{ channel: 1, tick: 0, length: 240, key: 60, velocity: 0.8, slide: false }], update: [], delete: [],
    } });
    expect(await mock.eval("m => m.notes()")).toHaveLength(1);
  };
  await mock.holdAudio(audio, "publication");
  try {
    await mock.dropAudio(audio, point, bytes);
    await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
    await addNote();
    const { generation, revision } = await arrangement(app);
    expect(await ipc(app, "arrangement_history", { generation, revision, undo: true }))
      .toMatchObject({ status: "applied", effect: { kind: "notes" } });
  } finally { await mock.releaseAudio(audio); }
  await expect.poll(async () => (await arrangement(app)).pendingRequests).toEqual([]);
  expect((await arrangement(app)).clips).toEqual([]);
  expect(await mock.eval("m => m.notes()")).toEqual([]);
  expect((await ipc<ProjectView>(app, "project_view")).projectCanRedo).toBe(true);

  await ipc(app, "project_save_as", { path: saved });
  await ipc(app, "project_open", { path: saved });
  const { generation, revision } = await arrangement(app);
  expect(revision).toBe(0);
  await mock.holdAudio(audio, "publication");
  const pending = ipc(app, "audio_import", { ...importCall({ generation, revision }).args, ticket: 12 });
  try {
    await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
    await addNote();
  } finally { await mock.releaseAudio(audio); }
  expect(await pending).toMatchObject({ status: "applied", revision: 2 });
  expect((await arrangement(app)).clips).toMatchObject([{ track: 2, startTick: 960 }]);
  expect(await mock.eval("m => m.notes()")).toHaveLength(1);
});

test("undo removes the clip and its asset in one step", async ({ app, mock }) => {
  const { playlist, point } = await openPlaylist(app, mock);
  const { generation, revision } = await arrangement(app);
  await mock.dropAudio(audio, point, bytes);
  await expect(playlist.getByRole("status")).toHaveText("1 clips");
  await expect.poll(() => edits(mock)).toEqual([importCall({ generation, revision }), waveform(generation, 4, 1)]);
  const imported = await arrangement(app);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(playlist.getByRole("status")).toHaveText("0 clips");
  expect(await arrangement(app)).toMatchObject({ generation, clips: [], audioAssets: [] });
  expect(await ipc<ProjectView>(app, "project_view")).toMatchObject({ projectCanUndo: false, projectCanRedo: true });
  await displayedFrames(app);
  expect(await edits(mock)).toEqual([importCall({ generation, revision }), waveform(generation, 4, 1),
    call("arrangement_history", { generation, revision: imported.revision, undo: true })]);
});

test("a multi-file drop imports only the first file and reports skipped files", async ({ app, mock }) => {
  const { playlist, point } = await openPlaylist(app, mock);
  const { generation, revision } = await arrangement(app);
  const other = "/qa/audio/Other.wav";
  await mock.registerAudio(audio, bytes);
  await mock.registerAudio(other, bytes);
  await expect(dropMessages(app)).toBeEmpty();
  await emitDrop(mock, [audio, other], point);
  await expectClipOption(playlist, "Break.Take.2 · Track 1 · 960 ticks");
  await expect(dropMessages(app)).not.toBeEmpty();
  await displayedFrames(app);
  expect(await importArgs(mock)).toEqual([importCall({ generation, revision }).args]);
});

test("a refused multi-file drop still reports the skipped files", async ({ app, mock }) => {
  const { playlist, point } = await openPlaylist(app, mock);
  const { generation, revision } = await arrangement(app);
  const other = "/qa/audio/Other.wav";
  await mock.registerAudio(audio, bytes);
  await mock.registerAudio(other, bytes);
  await mock.holdAudio(audio);
  await emitDrop(mock, [audio, other], point);
  await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
  await expect(dropMessages(app)).toBeEmpty();
  await mock.refuseAudio(audio);
  await expect(playlist.getByRole("alert")).toContainText(/decode|sound/i);
  await expect(dropMessages(app)).not.toBeEmpty();
  await displayedFrames(app);
  expect(await importArgs(mock)).toEqual([importCall({ generation, revision }).args]);
});

test("reports a refused playlist drop while an import is held", async ({ app, mock }) => {
  const { playlist, point } = await openPlaylist(app, mock);
  const { generation, revision } = await arrangement(app);
  await mock.holdAudio(audio);
  await mock.dropAudio(audio, point, bytes);
  await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
  await expect(dropMessages(app)).toBeEmpty();
  await mock.dropAudio("/qa/audio/Other.wav", point, bytes);
  await expect(dropMessages(app)).not.toBeEmpty();
  expect(await importArgs(mock)).toEqual([importCall({ generation, revision }).args]);
  await mock.releaseAudio(audio);
  await expectClipOption(playlist, "Break.Take.2 · Track 1 · 960 ticks");
});

test("discarding into New retires a held import before the decode finishes", async ({ app, mock }) => {
  const { playlist, point } = await openPlaylist(app, mock);
  const { generation, revision } = await arrangement(app);
  await mock.holdAudio(audio);
  await mock.dropAudio(audio, point, bytes);
  await expect(playlist.getByRole("status")).toHaveText("Importing audio…");
  await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
  await mock.dropAudio(audio, point, bytes);
  await app.keyboard.press("ControlOrMeta+n");
  await app.getByRole("dialog", { name: "Save changes?" }).getByRole("button", { name: "Don't save" }).click();
  await expect.poll(async () => (await mock.view()).generation).toBe(generation + 1);
  await mock.releaseAudio(audio);
  await expect(playlist.getByRole("status")).toHaveText("0 clips");
  await displayedFrames(app);
  expect(await arrangement(app)).toMatchObject({ generation: generation + 1, clips: [], audioAssets: [], pendingRequests: [] });
  expect(await ipc<ProjectView>(app, "project_view")).toMatchObject({ dirty: false, projectCanUndo: false, projectCanRedo: false });
  expect(await edits(mock)).toEqual([importCall({ generation, revision }), call("project_new")]);
});

test("a multi-file drop retired by New reports nothing about skipped files", async ({ app, mock }) => {
  const { playlist, point } = await openPlaylist(app, mock);
  const { generation, revision } = await arrangement(app);
  const other = "/qa/audio/Other.wav";
  await mock.registerAudio(audio, bytes);
  await mock.registerAudio(other, bytes);
  await mock.holdAudio(audio);
  await emitDrop(mock, [audio, other], point);
  await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
  await app.keyboard.press("ControlOrMeta+n");
  await app.getByRole("dialog", { name: "Save changes?" }).getByRole("button", { name: "Don't save" }).click();
  await expect.poll(async () => (await mock.view()).generation).toBe(generation + 1);
  await mock.releaseAudio(audio);
  await expect(playlist.getByRole("status")).toHaveText("0 clips");
  await displayedFrames(app);
  await expect(dropMessages(app)).toBeEmpty();
  expect(await edits(mock)).toEqual([importCall({ generation, revision }), call("project_new")]);
});

test("a refused decode preserves the project, history and selection", async ({ app, mock }) => {
  const { playlist, point } = await openPlaylist(app, mock);
  const before = await arrangement(app);
  const view = await ipc<ProjectView>(app, "project_view");
  await mock.holdAudio(audio);
  await mock.dropAudio(audio, point, bytes);
  await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
  await mock.refuseAudio(audio);
  await expect(playlist.getByRole("alert")).toContainText(/decode|sound/i);
  await expect(playlist.getByRole("status")).toHaveText("0 clips");
  expect(await arrangement(app)).toEqual(before);
  expect(await ipc<ProjectView>(app, "project_view")).toEqual(view);
  await expect(clipPicker(playlist)).toHaveAccessibleName("Selected playlist clip: None");
  await displayedFrames(app);
  expect(await edits(mock)).toEqual([importCall({ generation: before.generation, revision: before.revision })]);
});

const asset = { id: 4, sample: { path: "stale.wav", file: "samples/1-stale.wav" },
  sourceRate, sourceFrames, originalTempo: null, originalKey: null };
const clip = { id: 5, track: 2, name: "Stored audio", startTick: 960, muted: false,
  content: { type: "audio" as const, asset: 4, sourceStart: 0, sourceEnd: sourceFrames, gain: 1, reverse: false, fadeIn: 0, fadeOut: 0 } };
const storedArrangement = { tracks, clips: [clip], audioAssets: [asset], loopRegion: null };

async function overrideNextAudioView(app: Page, warnings: string[], missing?: boolean) {
  return app.evaluateHandle(({ warnings, missing }) => {
    const override = { used: false };
    const shell = (window as unknown as { __TAURI_INTERNALS__: {
      invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
    } }).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    shell.invoke = async (command, args) => {
      if (command !== "arrangement_view") return invoke(command, args);
      shell.invoke = invoke;
      const page = await invoke(command, args) as ArrangementPage;
      const audioAssets = missing === undefined ? page.audioAssets : page.audioAssets.map(asset => ({ ...asset, missing }));
      override.used = true;
      return { ...page, audioAssets, warnings };
    };
    return override;
  }, { warnings, missing });
}

test("relinking to the same path refetches the cached waveform", async ({ app, mock }) => {
  const { playlist, canvas, point } = await openPlaylist(app, mock);
  const { generation, revision } = await arrangement(app);
  const peaks = [{ x: 56, y: 39 }, { x: 56, y: 43 }];
  await mock.dropAudio(audio, point, bytes);
  await expect.poll(() => edits(mock)).toEqual([importCall({ generation, revision }), waveform(generation, 4, 1)]);
  await expect.poll(async () => {
    const [above, inside] = await pixelsAt(app, canvas, peaks);
    return above?.join(",") === inside?.join(",");
  }).toBe(false);
  const rendered = await pixelsAt(app, canvas, peaks);
  const before = await arrangement(app);
  // Keep the sample reference and cached waveform bucket while the view reports the source missing.
  const override = await overrideNextAudioView(app, [], true);
  await observeNativeChange(mock);
  const relink = playlist.getByRole("button", { name: "Relink missing audio" });
  await expect(relink).toBeEnabled();
  expect(await override.evaluate(state => state.used)).toBe(true);
  await override.dispose();
  await expect.poll(() => pixelsAt(app, canvas, peaks)).not.toEqual(rendered);
  expect(await edits(mock)).toEqual([importCall({ generation, revision }), waveform(generation, 4, 1)]);
  await mock.registerAudio(audio, generatedWav({ rate: sourceRate, samples: Array.from({ length: sourceFrames }, () => [0, 0] as const) }));
  await mock.eval(`m => m.queueDialog(${JSON.stringify(audio)})`);
  await relink.click();
  await expect(relink).toHaveCount(0);
  expect((await arrangement(app)).audioAssets).toEqual(before.audioAssets);
  await expect.poll(() => edits(mock)).toEqual([
    importCall({ generation, revision }), waveform(generation, 4, 1),
    call("audio_relink", { generation, revision: before.revision, asset: 4, path: audio }), waveform(generation, 4, 2),
  ]);
});

test.describe("a missing audio asset", () => {
  test.use({ seed: { project: { ...scene, nextId: 6, arrangement: storedArrangement }, files: soundsFor(["Kick"]) } });

  test("a missing asset can be relinked after a pending volume change", async ({ app, mock }) => {
    const { playlist, canvas } = await openPlaylist(app, mock);
    const before = await arrangement(app);
    expect(before.warnings.length).toBeGreaterThan(0);
    await clipPicker(playlist).click();
    await clipOption(playlist, "Stored audio · Track 1 · 960 ticks").click();
    await mock.registerAudio(audio, bytes);
    await mock.eval(`m => { m.queueDialog(${JSON.stringify(audio)}); m.holdCommand('project_edit'); }`);
    try {
      await app.getByRole("slider", { name: "Kick volume", exact: true }).press("ArrowDown");
      await expect.poll(() => mock.calls("project_edit")).toHaveLength(1);
      await playlist.getByRole("button", { name: "Relink missing audio" }).click();
      await expect(canvas).toHaveAttribute("aria-disabled", "true");
      expect(await mock.calls("audio_relink")).toHaveLength(0);
    } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    expect(await mock.calls("audio_relink")).toMatchObject([{ args: { asset: 4, revision: before.revision + 1 } }]);
    expect(await arrangement(app)).toMatchObject({ warnings: [], audioAssets: [{ id: 4, missing: false }] });
  });

  for (const stage of ["file read", "publication"] as const) {
    test(`relink survives a volume change during ${stage} and Undo restores the missing source`, async ({ app, mock }) => {
      const { playlist, canvas } = await openPlaylist(app, mock);
      const before = await arrangement(app);
      const initial = (await mock.view()).channels[0].volume;
      await clipPicker(playlist).click();
      await clipOption(playlist, "Stored audio · Track 1 · 960 ticks").click();
      await mock.registerAudio(audio, bytes);
      await mock.eval(`m => m.queueDialog(${JSON.stringify(audio)})`);
      if (stage === "file read") await mock.holdAudioRead(audio);
      else await mock.holdAudio(audio, "publication");
      try {
        await playlist.getByRole("button", { name: "Relink missing audio" }).click();
        await expect.poll(() => mock.calls("audio_relink")).toHaveLength(1);
        expect((await arrangement(app)).pendingRequests).toHaveLength(stage === "file read" ? 0 : 1);
        await app.getByRole("slider", { name: "Kick volume", exact: true }).press("ArrowDown");
        await expect.poll(async () => (await arrangement(app)).revision).toBe(before.revision + 1);
      } finally {
        if (stage === "file read") await mock.releaseAudioRead(audio);
        else await mock.releaseAudio(audio);
      }
      await expect.poll(() => mock.calls("arrangement_waveform")).toHaveLength(1);
      await expect(canvas).toHaveAttribute("aria-disabled", "false");
      const linked = await arrangement(app);
      expect(linked).toMatchObject({
        generation: before.generation, revision: before.revision + 2, clips: before.clips,
        audioAssets: [{ id: 4, missing: false }], warnings: [], pendingRequests: [],
      });
      const lowered = (await mock.view()).channels[0].volume;
      expect(lowered).toBeLessThan(initial);
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => arrangement(app)).toMatchObject({
        revision: linked.revision + 1, audioAssets: before.audioAssets, warnings: before.warnings,
      });
      expect((await mock.view()).channels[0].volume).toBe(lowered);
    });
  }

  test("Undo during relink preserves the missing source and Redo", async ({ app, mock }) => {
    const { playlist } = await openPlaylist(app, mock);
    const before = await arrangement(app);
    await clipPicker(playlist).click();
    await clipOption(playlist, "Stored audio · Track 1 · 960 ticks").click();
    await mock.registerAudio(audio, bytes);
    await mock.eval(`m => m.queueDialog(${JSON.stringify(audio)})`);
    await mock.holdAudio(audio, "publication");
    try {
      await playlist.getByRole("button", { name: "Relink missing audio" }).click();
      await expect.poll(async () => (await arrangement(app)).pendingRequests.length).toBe(1);
      await app.getByRole("slider", { name: "Kick volume", exact: true }).press("ArrowDown");
      await expect.poll(async () => (await arrangement(app)).revision).toBe(before.revision + 1);
      expect(await ipc(app, "arrangement_history", {
        generation: before.generation, revision: before.revision + 1, undo: true,
      })).toMatchObject({ status: "applied" });
    } finally { await mock.releaseAudio(audio); }
    await expect(playlist.getByRole("alert")).toContainText("Stale arrangement revision");
    expect((await ipc<ProjectView>(app, "project_view")).projectCanRedo).toBe(true);
    expect(await arrangement(app)).toMatchObject({ audioAssets: before.audioAssets, pendingRequests: [] });
  });

  test("relinks the selected asset and fetches its waveform", async ({ app, mock }) => {
    const { playlist } = await openPlaylist(app, mock);
    const before = await arrangement(app);
    expect(before.audioAssets).toMatchObject([{ id: asset.id, sample: { path: asset.sample.path }, missing: true }]);
    await clipPicker(playlist).click();
    await clipOption(playlist, "Stored audio · Track 1 · 960 ticks").click();
    await expect(playlist.getByRole("button", { name: "Relink missing audio" })).toBeEnabled();
    await displayedFrames(app);
    expect(await edits(mock)).toEqual([]);
    await mock.registerAudio(audio, bytes);
    await mock.eval(`m => m.queueDialog(${JSON.stringify(audio)})`);
    const relink = playlist.getByRole("button", { name: "Relink missing audio" });
    await relink.click();
    await expect(relink).toHaveCount(0);
    await expect.poll(() => edits(mock)).toEqual([
      call("audio_relink", { generation: before.generation, revision: before.revision, asset: 4, path: audio }),
      waveform(before.generation, 4, 1),
    ]);
    expect(await arrangement(app)).toMatchObject({ warnings: [], audioAssets: [{ ...asset, missing: false, sample: { path: "Break.Take.2.wav", file: null } }] });
    await displayedFrames(app);
    expect(await edits(mock)).toEqual([
      call("audio_relink", { generation: before.generation, revision: before.revision, asset: 4, path: audio }),
      waveform(before.generation, 4, 1),
    ]);
  });
});

test.describe("a decoded asset with different source geometry", () => {
  const mismatchedBytes = generatedWav({ rate: sourceRate * 2, samples: Array.from({ length: sourceFrames }, () => [-8192, 8192] as const) });
  test.use({ seed: { project: { ...scene, nextId: 6, arrangement: storedArrangement, arrangementMedia: { 4: mismatchedBytes } }, files: soundsFor(["Kick"]) } });

  test("renders its waveform even when a warning says the asset is missing", async ({ app, mock }) => {
    const before = await arrangement(app);
    expect(before.audioAssets).toEqual([{ ...asset, missing: false }]);
    expect(before.warnings).toEqual([expect.stringContaining("decoded geometry differs")]);
    const { playlist, canvas } = await openPlaylist(app, mock);
    await clipPicker(playlist).click();
    await clipOption(playlist, "Stored audio · Track 1 · 960 ticks").click();
    const override = await overrideNextAudioView(app, ["Audio asset 4 is missing; relink it to hear its clips."]);
    await observeNativeChange(mock);
    await expect.poll(() => override.evaluate(state => state.used)).toBe(true);
    await override.dispose();
    await expect(canvas).toHaveAttribute("aria-disabled", "false");
    await displayedFrames(app);
    await expect(playlist.getByRole("button", { name: "Relink missing audio" })).toHaveCount(0);
    await expect.poll(() => edits(mock)).toEqual([waveform(before.generation, 4, 1)]);
    await expect.poll(async () => {
      const [above, inside] = await pixelsAt(app, canvas, [{ x: 56, y: 39 }, { x: 56, y: 43 }]);
      return above?.join(",") === inside?.join(",");
    }).toBe(false);
  });
});

test.describe("waveform source changes during an in-flight request", () => {
  test.use({ seed: { project: { ...scene, nextId: 6, arrangement: storedArrangement, arrangementMedia: { 4: bytes } }, files: soundsFor(["Kick"]) } });

  test.beforeEach(async ({ page }) => {
    // The Playlist requests its first waveform on mount. All init scripts have
    // installed the mock by "interactive", before the app module starts.
    await page.addInitScript(() => {
      document.addEventListener("readystatechange", () => {
        const { __grooviqMock } = window as unknown as { __grooviqMock: { holdWaveform: (request: number) => void } };
        __grooviqMock.holdWaveform(1);
      }, { once: true });
    });
  });

  test("retries the visible bucket after the native source-replaced response", async ({ app, mock }) => {
    const before = await arrangement(app);
    await openPlaylist(app, mock);
    await expect.poll(() => edits(mock)).toEqual([waveform(before.generation, 4, 1)]);
    const replacement = "/qa/new/stale.wav";
    await mock.registerAudio(replacement, generatedWav({ rate: sourceRate, samples: Array.from({ length: sourceFrames }, () => [0, 0] as const) }));
    const args = { generation: before.generation, revision: before.revision, asset: 4, path: replacement };
    expect(await ipc(app, "audio_relink", { ...args, ticket: 1 })).toMatchObject({ status: "applied" });
    await mock.releaseWaveform(1);
    await expect.poll(() => edits(mock)).toEqual([
      waveform(before.generation, 4, 1), call("audio_relink", args), waveform(before.generation, 4, 2),
    ]);
    await displayedFrames(app);
    expect(await edits(mock)).toEqual([
      waveform(before.generation, 4, 1), call("audio_relink", args), waveform(before.generation, 4, 2),
    ]);
  });
});

test.describe("retina input", () => {
  test.use({ deviceScaleFactor: 2 });

  for (const { platform, scale } of [{ platform: "MacIntel", scale: 1 }, { platform: "Win32", scale: 2 }]) {
    test.describe(platform, () => {
      test.beforeEach(async ({ page }) => {
        await page.addInitScript(value => Object.defineProperty(navigator, "platform", { value }), platform);
      });

      test("places the clip on the second track under a DPR 2 pointer", async ({ app, mock }) => {
        const { box, playlist } = await openPlaylist(app, mock);
        const { generation, revision } = await arrangement(app);
        expect(await app.evaluate(() => [navigator.platform, window.devicePixelRatio])).toEqual([platform, 2]);
        await mock.registerAudio(audio, bytes);
        await emitDrop(mock, [audio], { x: (box.x + 108) * scale, y: (box.y + 104) * scale });
        await expectClipOption(playlist, "Break.Take.2 · Track 2 · 1920 ticks");
        await displayedFrames(app);
        expect(await importArgs(mock)).toEqual([importCall({ generation, revision }, audio, 3, 1920).args]);
      });
    });
  }
});

test("a drop outside the playlist goes to the rack", async ({ app, mock }) => {
  await openPlaylist(app, mock);
  const rack = app.getByRole("region", { name: "Channel rack" });
  const box = await rack.boundingBox();
  if (!box) throw new Error("Channel rack is missing");
  const { generation } = await mock.view();
  await mock.dropAudio(audio, { x: box.x + 12, y: box.y + 24 }, bytes);
  await expect(rack.getByRole("group", { name: "Break.Take.2" })).toBeVisible();
  expect(await arrangement(app)).toMatchObject({ clips: [], audioAssets: [] });
  await displayedFrames(app);
  expect(await edits(mock)).toEqual([call("channel_add", { generation, path: audio })]);
});
