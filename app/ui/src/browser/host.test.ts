import { afterEach, expect, test, vi } from "vitest";
import type { invokeCommand } from "../api/ipc";
import type { LibrarySnapshot } from "../api/generated/contract";
import { registerAdjustment } from "../project/pending";
import { BrowserModel } from "./browser";
import { placementHost, type PlacementPort } from "./host";
import { isSoundUndo, soundForUndo } from "./placementUndo";
import type { RecoveredPlacement } from "./placementFlow";
import { soundNotices } from "./notices";
import { nativeLibrary } from "./native";
import { PlacementDrag, type Destination } from "./placement";

afterEach(() => { vi.useRealTimers(); });

async function fixture() {
  vi.useFakeTimers();
  const project = { generation: 9, replacements: 2 };
  const folder: LibrarySnapshot["folders"][number] = {
    id: 8, revision: "9007199254740993", status: "ready", sounds: 3, name: "Pack", limits: [], unreadable: 0, scanned: null,
  };
  const hits = ["Kick", "Snare", "Hat"].map((name, i) => ({ id: String(i).padStart(32, "0"), name, folder: "Kit" }));
  const invoke = vi.fn(async (cmd: string): Promise<unknown> => {
    switch (cmd) {
      case "library_folders": return { folders: [{ ...folder }], ticket: "0", notice: null, restoring: false };
      case "library_search": return { revision: folder.revision, hits, next: null };
      case "library_contains": return true;
      case "library_preview":
      case "library_stop":
      case "library_refresh": return null;
      default: throw new Error(cmd);
    }
  });
  const waiting = vi.fn<PlacementPort["waiting"]>();
  const submit = vi.fn<PlacementPort["submit"]>().mockResolvedValue(undefined);
  const current = vi.fn<PlacementPort["current"]>(() => project);
  const library = nativeLibrary(invoke as typeof invokeCommand);
  const report = vi.fn();
  const hidden = vi.fn();
  const progress = vi.fn((message: string) => () => hidden(message));
  const cancelPlacement = vi.fn(() => false);
  const host = placementHost({ waiting, submit, current, report, progress, cancelPlacement }, library);
  const model = new BrowserModel(host);
  const close = model.connect();
  await vi.advanceTimersByTimeAsync(0);
  return { model, host, project, folder, waiting, submit, current, close, invoke, report, progress, hidden, cancelPlacement };
}

test("keyboard placement flushes the latest choice and submits only the original IDs and exact revision", async () => {
  const { model, waiting, submit, folder, project } = await fixture();
  model.move(0);
  model.move(1);
  const picked = model.selected!;
  expect(waiting).not.toHaveBeenCalled();
  model.enter();
  expect(waiting).toHaveBeenCalledWith(picked);
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    project, destination: { kind: "append" }, sound: { root: 8, revision: folder.revision, id: picked.id },
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(waiting.mock.calls).toEqual([[picked], [null]]);
});

test("releasing an unselected sound on a step or Playlist preserves the other waiting pick", async () => {
  const { model, project, submit, waiting } = await fixture();
  model.move(0);
  const selected = model.selected!;
  const source = { project, sound: model.row(1)! };
  const targets: Destination[] = [
    { kind: "hit", pattern: { generation: 9, patternId: 7, revision: 3 }, step: 3 },
    { kind: "clip", stamp: { generation: 9, revision: 8 }, track: 12, startTick: 960 },
  ];
  for (const destination of targets) {
    const pointer = { pointerId: 1, x: 10, y: 1 };
    const away = { ...pointer, x: 50 };
    const drag = new PlacementDrag(pointer, source);
    const target = { destination, layout: 2 };
    drag.move(away, source, target);
    const released = drag.release(away, source, target);
    if (released?.kind !== "place") throw new Error("No placement");
    await model.place(released.request);
    expect(model.selected).toEqual(selected);
    expect(submit.mock.lastCall?.[0].destination).toEqual(destination);
    expect(submit.mock.lastCall?.[0].sound.id).toBe(source.sound.id);
  }
  expect(submit).toHaveBeenCalledTimes(2);
  expect(waiting.mock.calls).toEqual([[selected]]);
});

test("a refreshed local ID cannot silently switch the original drag to a new native revision", async () => {
  const { model, project, submit, host, folder } = await fixture();
  model.move(0);
  const original = model.selected!;
  folder.revision = "9007199254740994";
  await host.refresh(8);
  await vi.advanceTimersByTimeAsync(0);
  expect(model.selected?.revision).not.toBe(original.revision);
  await model.place({ project, sound: original, destination: { kind: "append" } });
  expect(submit).not.toHaveBeenCalled();
  expect(model.selected?.id).toBe(original.id);
  expect(model.error).toBeTruthy();
});

test("a modal, replacement or stale pattern generation blocks the handoff", async () => {
  const { model, current, project, submit } = await fixture();
  const sound = model.row(1)!;
  current.mockReturnValueOnce(null).mockReturnValueOnce({ ...project, replacements: 3 });
  await model.place({ project, sound, destination: { kind: "append" } });
  await model.place({ project, sound, destination: { kind: "append" } });
  await model.place({ project, sound, destination: { kind: "hit", pattern: { generation: 10, patternId: 1, revision: 2 }, step: 0 } });
  expect(submit).not.toHaveBeenCalled();
});

test("closing the panel stops polling and teardown cannot republish a pending choice", async () => {
  const { model, invoke, host, waiting, folder, close } = await fixture();
  folder.status = "scanning";
  await host.refresh(8);
  model.move(0);
  host.setOpen?.(false);
  close();
  const calls = invoke.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(invoke).toHaveBeenCalledTimes(calls);
  expect(waiting.mock.calls).toEqual([[null]]);
});

test("a delayed drop never clears a newer pick, and a release after teardown cannot submit", async () => {
  const { model, project, close, submit } = await fixture();
  let resolve!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(done => { resolve = done; }));
  model.move(0);
  const request = { project, sound: model.selected!, destination: { kind: "append" as const } };
  const placing = model.place(request);
  model.move(1);
  const newer = model.selected!;
  resolve();
  await placing;
  expect(model.selected).toEqual(newer);
  close();
  await model.place(request);
  expect(submit).toHaveBeenCalledTimes(1);
});

test("a disconnected folder refuses placement while retaining the waiting sound", async () => {
  const { host, folder, model, submit } = await fixture();
  model.move(0);
  const sound = model.selected!;
  folder.status = "missing";
  await host.refresh(8);
  await model.place();
  expect(submit).not.toHaveBeenCalled();
  expect(model.selected).toEqual(sound);
});

test("rapid drops and a real Enter wait in order and preserve the original target", async () => {
  const { model, project, submit, report } = await fixture();
  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const kick = model.row(0)!;
  const snare = model.row(1)!;
  const hat = model.row(2)!;
  const step = { kind: "hit" as const, pattern: { generation: 9, patternId: 7, revision: 3 }, step: 3 };
  const first = model.place({ project, sound: kick, destination: { kind: "append" } });
  model.move(1);
  model.enter();
  for (let i = 0; i < 20; i++) model.enter(false, true);
  const last = model.place({ project, sound: hat, destination: step });
  step.step = 4;
  step.pattern.revision = 5;
  expect(submit).toHaveBeenCalledTimes(1);
  expect(model.canPlace).toBe(true);
  release();
  await Promise.all([first, last]);
  expect(submit.mock.calls.map(([r]) => r.sound.id)).toEqual([kick.id, snare.id, hat.id]);
  expect(submit.mock.lastCall?.[0].destination).toEqual({ ...step, step: 3, pattern: { ...step.pattern, revision: 3 } });
  expect(report).not.toHaveBeenCalled();
});

test("eight placements may wait and the next refusal reaches the bottom line", async () => {
  const { model, project, submit, report } = await fixture();
  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const drop = () => model.place({ sound: model.row(0)!, project, destination: { kind: "append" } });
  const accepted = Array.from({ length: 9 }, drop);
  expect(report).not.toHaveBeenCalled();
  await drop();
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "refused", text: model.error }));
  expect(model.error).toBeTruthy();
  release();
  await Promise.all(accepted);
  expect(submit).toHaveBeenCalledTimes(9);
});

test("an unreadable drop is reported even when another pick is waiting", async () => {
  const { model, invoke, project, report, submit } = await fixture();
  model.move(0);
  const hat = model.row(2)!;
  invoke.mockResolvedValueOnce({ kind: "unreadable" });
  model.details.request(hat);
  await vi.advanceTimersByTimeAsync(60);
  await model.place({ sound: hat, project, destination: { kind: "append" } });
  expect(submit).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "refused", text: model.error }));
  expect(model.error).toBeTruthy();
  expect(model.selected).toEqual(model.row(0));
});

test("a failed placement reports its reason and lets the next request run", async () => {
  const { model, project, submit, report } = await fixture();
  submit.mockRejectedValueOnce("unreadable");
  const place = (row: number) => model.place({ sound: model.row(row)!, project, destination: { kind: "append" } });
  await Promise.all([place(0), place(1)]);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(report).toHaveBeenCalledTimes(1);
});

test("a queued Enter cannot move into the project opened while it waited", async () => {
  const { model, project, submit, report } = await fixture();
  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  model.move(0);
  model.enter();
  model.move(1);
  model.enter();
  project.replacements++;
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(1);
});

test("teardown retires queued drops without sending them into a new session", async () => {
  const { model, project, submit, close } = await fixture();
  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const drop = () => model.place({ sound: model.row(0)!, project, destination: { kind: "append" } });
  const requests = [drop(), drop()];
  close();
  model.connect();
  release();
  await Promise.all(requests);
  await vi.advanceTimersByTimeAsync(0);
  expect(submit).toHaveBeenCalledTimes(1);
});

test("an unreadable answer that arrives while queued prevents submission and reaches the bottom line", async () => {
  const { model, project, submit, invoke, report } = await fixture();
  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const drop = (n: number) => model.place({ project, sound: model.row(n)!, destination: { kind: "append" } });
  const sequence = [drop(0), drop(1), drop(2)];
  invoke.mockResolvedValueOnce({ kind: "unreadable" });
  model.details.request(model.row(1)!);
  await vi.advanceTimersByTimeAsync(60);
  release();
  await Promise.all(sequence);
  expect(report).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls.map(([r]) => r.sound.id)).toEqual([model.row(0)!.id, model.row(2)!.id]);
});

test("the active name appears at 300 ms and a queued gesture keeps its own start time", async () => {
  const { model, project, submit, progress, hidden } = await fixture();
  let first!: () => void;
  let second!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { first = resolve; }))
    .mockReturnValueOnce(new Promise<void>(resolve => { second = resolve; }));
  const drop = (index: number) => model.place({ project, destination: { kind: "append" }, sound: model.row(index)! });
  const a = drop(0);
  await vi.advanceTimersByTimeAsync(150);
  const b = drop(1);
  await vi.advanceTimersByTimeAsync(149);
  expect(progress).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(progress).toHaveBeenCalledTimes(1);
  expect(progress.mock.calls[0][0]).toContain(model.row(0)!.name);
  await vi.advanceTimersByTimeAsync(300);
  expect(progress).toHaveBeenCalledTimes(1);
  first();
  await a;
  expect(hidden.mock.calls[0]).toEqual(progress.mock.calls[0]);
  expect(progress.mock.calls[1][0]).toContain(model.row(1)!.name);
  second();
  await b;
  expect(hidden.mock.calls).toEqual(progress.mock.calls);
});

test("fast success and refusal leave no timer that can replace the next action", async () => {
  const { model, project, submit, progress, report } = await fixture();
  const drop = () => model.place({ project, destination: { kind: "append" }, sound: model.row(0)! });
  await drop();
  submit.mockRejectedValueOnce({ kind: "patternChanged" });
  await drop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(report).toHaveBeenCalledTimes(1);
  expect(progress).not.toHaveBeenCalled();
});

test("Escape hides the active hint, keeps the pick and lets only the next gesture proceed", async () => {
  const { model, project, submit, progress, hidden, cancelPlacement, report } = await fixture();
  let stop!: () => void;
  submit.mockReturnValueOnce(new Promise<void>((_, reject) => { stop = () => reject("cancelled"); }));
  cancelPlacement.mockImplementationOnce(() => { stop(); return true; });
  model.move(0);
  const pick = model.selected!;
  const a = model.place();
  const b = model.place({ project, sound: model.row(1)!, destination: { kind: "append" } });
  await vi.advanceTimersByTimeAsync(300);
  expect(model.cancelPlacement()).toBe(true);
  expect(hidden).toHaveBeenCalledTimes(1);
  await Promise.all([a, b]);
  expect(model.selected).toEqual(pick);
  expect(submit.mock.calls.map(([r]) => r.sound.id)).toEqual([pick.id, model.row(1)!.id]);
  expect(progress).toHaveBeenCalledTimes(2);
  expect(hidden).toHaveBeenCalledTimes(2);
  expect(report).not.toHaveBeenCalled();
  expect(model.cancelPlacement()).toBe(false);
});

test("teardown withdraws a visible hint once and a late answer cannot hide another", async () => {
  const { model, submit, close, hidden, progress, cancelPlacement } = await fixture();
  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  model.move(0);
  const pending = model.place();
  await vi.advanceTimersByTimeAsync(350);
  close();
  await pending;
  expect(cancelPlacement).toHaveBeenCalledExactlyOnceWith(true);
  expect(hidden).toHaveBeenCalledTimes(1);
  model.connect();
  release();
  await vi.advanceTimersByTimeAsync(1000);
  expect(progress).toHaveBeenCalledTimes(1);
  expect(hidden).toHaveBeenCalledTimes(1);
});

test("the native adapter and host report the recovered pick and distinguish a late Escape", async () => {
  const { model, submit, report, waiting } = await fixture();
  for (const escapeAfterSend of [false, true]) {
    submit.mockResolvedValueOnce({ escapeAfterSend });
    model.audition(0);
    await model.place();
    expect(report).toHaveBeenLastCalledWith({
      kind: "added", sound: expect.objectContaining({ id: model.row(0)!.id }), text: expect.stringContaining(model.row(0)!.name),
    });
    expect(waiting).toHaveBeenLastCalledWith(null);
    expect(model.selected).toBeUndefined();
  }
  expect(report).toHaveBeenCalledTimes(2);
  expect(report.mock.calls[0][0].text).not.toBe(report.mock.calls[1][0].text);
});

test("a retired queue cannot report recovery or clear the remounted choice", async () => {
  const { model, submit, report, close } = await fixture();
  let resolve!: (result: RecoveredPlacement) => void;
  submit.mockReturnValueOnce(new Promise<RecoveredPlacement>(done => { resolve = done; }));
  model.move(0);
  const pending = model.place();
  close();
  await pending;
  model.connect();
  await vi.advanceTimersByTimeAsync(0);
  model.move(1);
  const picked = model.selected!;
  expect(picked).toBeDefined();
  resolve({ escapeAfterSend: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(report).not.toHaveBeenCalled();
  expect(model.selected).toBe(picked);
});

test("a success after the choice was cleared does not clear a newer error", async () => {
  const { model, submit } = await fixture();
  let resolve!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(done => { resolve = done; }));
  model.move(0);
  const pending = model.place();
  model.clearSelection();
  await model.place();
  expect(model.error).toBeTruthy();
  resolve();
  await pending;
  expect(model.error).toBeTruthy();
});

test("a second pointer click only repeats the add when a different pick is waiting", async () => {
  const { model, submit } = await fixture();
  model.move(0);
  model.addClick(1);
  model.addClick(2);
  model.move(1);
  model.addClick(3);
  await vi.advanceTimersByTimeAsync(0);
  expect(submit.mock.calls.map(([r]) => r.sound.id)).toEqual([model.row(0)!.id, model.row(1)!.id]);
});

test("two separate single clicks on the same waiting pick both add it", async () => {
  const { model, submit } = await fixture();
  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  model.move(0);
  model.addClick(1);
  await vi.advanceTimersByTimeAsync(1500);
  model.addClick(1);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(submit.mock.calls.map(([r]) => r.sound.id)).toEqual([model.row(0)!.id, model.row(0)!.id]);
});

test("a replacement accounts for the active sound and all queued choices", async () => {
  const { model, submit } = await fixture();
  submit.mockReturnValueOnce(new Promise<void>(() => {}));
  const pending = [0, 1, 2].map(index => { model.move(index); return model.place(); });
  expect(model.retirePlacements()).toContain("3");
  await Promise.all(pending);
  expect(submit).toHaveBeenCalledTimes(1);
});

test("a recovered retry clears the previous refusal without inventing Undo", async () => {
  const { model, submit, report } = await fixture();
  const line = soundNotices();
  report.mockImplementation(line.show);
  model.move(0);
  submit.mockRejectedValueOnce("timeout");
  await model.place();
  expect(line.snapshot()).toMatchObject({ kind: "refused", sound: { id: model.row(0)!.id } });
  submit.mockResolvedValueOnce({ escapeAfterSend: false });
  await model.place();
  const recovered = report.mock.lastCall![0];
  expect(recovered.kind).toBe("added");
  expect(line.snapshot()).toBe(recovered);
  expect(line.snapshot()?.token).toBeUndefined();
});

async function undoFixture(initial: string | null = "9:1:45", failDrop = false) {
  const f = await fixture();
  const head = { token: initial };
  f.model.host.undoHead = async () => head.token;
  if (failDrop) f.model.host.undoHead = vi.fn(f.model.host.undoHead).mockRejectedValueOnce("offline");
  let reply!: (result?: RecoveredPlacement) => void;
  let stop!: () => void;
  f.submit.mockReturnValueOnce(new Promise<void | RecoveredPlacement>((resolve, reject) => {
    reply = resolve;
    stop = () => reject("cancelled");
  }));
  const cancel = vi.fn(() => { stop(); return true; });
  f.model.host.cancelUnsent = cancel;
  f.model.move(0);
  const placed = f.model.place();
  return { ...f, head, cancel, reply, placed };
}

test("immediate Undo cancels only the unsent sound and reports its name", async () => {
  const { model, cancel, placed, report } = await undoFixture();
  const sound = model.pendingUndo.snapshot()!;
  expect(isSoundUndo(sound.id)).toBe(true);
  expect(isSoundUndo("9:1:45")).toBe(false);
  expect(await model.undoPending(sound.id)).toBeNull();
  await placed;
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(model.pendingUndo.snapshot()).toBeNull();
  expect(report).toHaveBeenCalledExactlyOnceWith({ kind: "cancelled", text: expect.stringContaining(model.row(0)!.name) });
  expect(await model.undoPending("9:1:45")).toBe("9:1:45");
});

test("a step or knob after the drop leaves placement alone and keeps native Undo targeted", async () => {
  const { model, head, cancel, reply, placed } = await undoFixture();
  const sound = model.pendingUndo.snapshot()!;
  head.token = "9:1:46";
  expect(await model.undoPending(sound.id)).toBeNull();
  expect(await model.undoPending("9:1:46")).toBe("9:1:46");
  expect(await model.undoPending()).toBeUndefined();
  expect(cancel).not.toHaveBeenCalled();
  reply();
  await placed;
  expect(model.pendingUndo.snapshot()).toBeNull();
  expect(model.selected).toBeUndefined();
});

test("a sound published between press and click resolves only its returned native token", async () => {
  const { model, reply, placed, cancel } = await undoFixture();
  const pressed = model.pendingUndo.snapshot()!.id;
  model.acceptedPlacement("9:1:47");
  reply();
  await placed;
  expect(await model.undoPending(pressed)).toBe("9:1:47");
  expect(await model.undoPending(pressed + "0")).toBeNull();
  expect(cancel).not.toHaveBeenCalled();
});

test("several waiting sounds undo newest first without sending the retired sounds", async () => {
  const { model, submit, placed, cancel } = await undoFixture();
  const first = model.pendingUndo.snapshot();
  model.move(1);
  const second = model.place();
  const middle = model.pendingUndo.snapshot();
  model.move(2);
  const third = model.place();
  expect(await model.undoPending()).toBeNull();
  await third;
  expect(model.pendingUndo.snapshot()?.id).toBe(middle?.id);
  expect(await model.undoPending()).toBeNull();
  await second;
  expect(model.pendingUndo.snapshot()?.id).toBe(first?.id);
  expect(cancel).not.toHaveBeenCalled();
  expect(await model.undoPending()).toBeNull();
  await placed;
  expect(submit).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});

test("the first sound lands over an intervening step, so Undo cancels the second sound first", async () => {
  const { model, head, cancel, reply, placed } = await undoFixture();
  model.move(1);
  const next = model.place();
  head.token = "9:1:46";
  expect(await model.undoPending()).toBeUndefined();
  head.token = "9:1:47";
  model.acceptedPlacement(head.token);
  expect(await model.undoPending()).toBeNull();
  await next;
  expect(cancel).not.toHaveBeenCalled();
  reply();
  await placed;
});

test.each(["dialog", "generation", "replacement", "retired", "newer drop"])(
  "Undo rechecks the project and pending sound after its read (%s)", async reason => {
    const { model, current, project, cancel, reply, placed, report } = await undoFixture();
    let resume!: (head: string) => void;
    model.host.undoHead = () => new Promise(resolve => { resume = resolve; });
    const undo = model.undoPending();
    const previous = model.pendingUndo.snapshot();
    if (reason === "dialog") current.mockReturnValue(null);
    if (reason === "generation") current.mockReturnValue({ ...project, generation: 10 });
    if (reason === "replacement") current.mockReturnValue({ ...project, replacements: 3 });
    if (reason === "retired") {
      model.retirePlacements();
      expect(model.pendingUndo.snapshot()).toBeNull();
    }
    if (reason === "newer drop") {
      model.host.undoHead = async () => "9:1:45";
      model.move(1);
      void model.place();
      expect(model.pendingUndo.snapshot()?.id).not.toBe(previous?.id);
    }
    resume("9:1:45");
    expect(await undo).toBeNull();
    expect(cancel).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    reply();
    await placed;
  },
);

test("a failed head read cannot masquerade as an empty Undo history", async () => {
  const { model, cancel, report, placed } = await undoFixture(null);
  model.host.undoHead = vi.fn().mockRejectedValueOnce("offline").mockResolvedValue(null);
  expect(await model.undoPending()).toBeNull();
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ kind: "refused" }));
  expect(cancel).not.toHaveBeenCalled();
  expect(await model.undoPending()).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(1);
  await placed;
});

test.each(["button", "shortcut"])("a sent sound waits for its own receipt (%s)", async action => {
  const { model, cancel, reply, placed } = await undoFixture();
  const id = model.pendingUndo.snapshot()!.id;
  cancel.mockReturnValue(false);
  const undo = model.undoPending(action === "button" ? id : undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(cancel).toHaveBeenCalledTimes(1);
  model.acceptedPlacement("9:1:47");
  reply();
  expect(await undo).toBe("9:1:47");
  await placed;
});

test("cancel dismisses progress even while the worker is still clearing the sound", async () => {
  const { model, cancel, reply, hidden, progress, placed } = await undoFixture();
  cancel.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(301);
  expect(progress).toHaveBeenCalledTimes(1);
  await model.undoPending();
  expect(hidden).toHaveBeenCalledTimes(1);
  expect(model.pendingUndo.snapshot()).toBeNull();
  reply();
  await placed;
});

test("a failed drop read leaves the sound ahead of a nonempty native history", async () => {
  const { model, cancel, placed } = await undoFixture("9:1:45", true);
  expect(await model.undoPending()).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(1);
  await placed;
});

test("a pending knob adjustment enters history before the drop", async () => {
  const { model, submit } = await fixture();
  let head = "9:1:45";
  const unregister = registerAdjustment(() => { head = "9:1:46"; }, () => false);
  try {
    model.host.undoHead = async () => head;
    model.move(0);
    let release!: () => void;
    submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    const cancel = vi.fn(() => { release(); return true; });
    model.host.cancelUnsent = cancel;
    const placement = model.place();
    expect(head).toBe("9:1:46");
    expect(await model.undoPending()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
    await placement;
  } finally { unregister(); }
});

test("a receipt that arrives during the head read wins even after the queue empties", async () => {
  const { model, reply, placed, cancel } = await undoFixture();
  let resume!: (head: string) => void;
  model.host.undoHead = () => new Promise(resolve => { resume = resolve; });
  const undo = model.undoPending();
  model.acceptedPlacement("9:1:47");
  reply();
  await placed;
  expect(model.pendingUndo.snapshot()).toBeNull();
  resume("9:1:47");
  expect(await undo).toBe("9:1:47");
  expect(cancel).not.toHaveBeenCalled();
});

test.each(["lost reply", "no token", "receipt"])("another drop stays pending after the first lands (%s)", async mode => {
  const { model, head, cancel, reply, placed, submit } = await undoFixture();
  let finish!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  cancel.mockImplementation(() => { finish(); return true; });
  model.move(1);
  const next = model.place();
  const id = model.pendingUndo.snapshot()!.id;
  head.token = "9:1:47";
  if (mode === "lost reply") reply({ escapeAfterSend: false });
  else {
    model.acceptedPlacement(mode === "receipt" ? head.token : undefined);
    reply();
  }
  await placed;
  expect(model.pendingUndo.snapshot()?.id).toBe(id);
  expect(await model.undoPending()).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(1);
  await next;
  expect(model.pendingUndo.snapshot()).toBeNull();
});

test("an empty history at the drop still yields to the first later edit", async () => {
  const { model, head, cancel, reply, placed } = await undoFixture(null);
  head.token = "9:1:46";
  expect(await model.undoPending()).toBeUndefined();
  expect(cancel).not.toHaveBeenCalled();
  reply();
  await placed;
});

test("a late drop read cannot overwrite an earlier placement's receipt", async () => {
  const { model, cancel, reply, placed } = await undoFixture();
  let resolve!: (token: string) => void;
  model.host.undoHead = () => new Promise(done => { resolve = done; });
  model.move(1);
  const next = model.place();
  model.acceptedPlacement("9:1:47");
  resolve("9:1:45");
  model.host.undoHead = async () => "9:1:47";
  expect(await model.undoPending()).toBeNull();
  expect(cancel).not.toHaveBeenCalled();
  await next;
  reply();
  await placed;
});

test("the middle drop's delayed head cannot replace the newest of three drops", async () => {
  const { model, reply, placed } = await undoFixture();
  let resolve!: (token: string) => void;
  model.host.undoHead = () => new Promise(done => { resolve = done; });
  model.move(1);
  const middle = model.place();
  model.host.undoHead = async () => "9:1:47";
  model.move(2);
  const last = model.place();
  const newest = model.pendingUndo.snapshot()!.id;
  await vi.advanceTimersByTimeAsync(0);
  expect(model.pendingUndo.snapshot()?.token).toBe("9:1:47");
  resolve("9:1:46");
  await vi.advanceTimersByTimeAsync(0);
  expect(model.pendingUndo.snapshot()?.id).toBe(newest);
  reply();
  await Promise.all([placed, middle, last]);
});

test.each(["adjusting", "reading", "recording", "unavailable"] as const)(
  "an unsent sound does not take over a shared line that is %s", async state => {
    const { model, reply, placed } = await undoFixture();
    const sound = model.pendingUndo.snapshot()!;
    expect(soundForUndo(sound, state)).toBeUndefined();
    reply();
    await placed;
  },
);

test("only the sound awaiting its own receipt remains actionable while adjusting", async () => {
  const { model, reply, placed } = await undoFixture();
  const first = model.pendingUndo.snapshot()!.id;
  model.sentPlacement();
  expect(soundForUndo(model.pendingUndo.snapshot(), "adjusting")?.id).toBe(first);
  model.move(1);
  const next = model.place();
  expect(soundForUndo(model.pendingUndo.snapshot(), "adjusting")).toBeUndefined();
  reply();
  await Promise.all([placed, next]);
});

test("queued swaps follow only consecutive receipts on their own sampler until retirement", async () => {
  const { model, project, submit } = await fixture();
  const destination = { kind: "swap" as const, channel: 7, name: "Kick", sampleRevision: "a" };
  const drop = (index: number) => model.place({ project, destination, sound: model.row(index)! });
  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const pending = [drop(0), drop(1), drop(2)];
  model.acceptedSwap({ channel: 8, sampleRevision: "a" }, "other");
  model.acceptedSwap(destination, "b");
  submit.mockImplementationOnce(async ({ destination }) => {
    if (destination.kind === "swap") model.acceptedSwap(destination, "c");
  });
  release();
  await Promise.all(pending);
  expect(submit.mock.calls.map(([r]) => r.destination)).toEqual([
    destination, { ...destination, sampleRevision: "b" }, { ...destination, sampleRevision: "c" },
  ]);
  model.acceptedSwap({ channel: 7, sampleRevision: "foreign" }, "d");
  expect(model.resolveSwap(destination).sampleRevision).toBe("c");
  model.retirePlacements();
  expect(model.resolveSwap(destination)).toEqual(destination);
});

test("recovering a later drop preserves the earlier receipt for an outstanding Undo", async () => {
  const { model, submit, reply, placed } = await undoFixture();
  const first = model.pendingUndo.snapshot()!.id;
  let resume!: (head: string) => void;
  model.host.undoHead = () => new Promise(resolve => { resume = resolve; });
  const held = model.undoPending(first);
  model.acceptedPlacement("9:1:47");
  reply();
  await placed;

  model.host.undoHead = async () => "9:1:47";
  submit.mockResolvedValueOnce({ escapeAfterSend: false });
  model.move(1);
  const next = model.place();
  const second = model.pendingUndo.snapshot()!.id;
  await next;
  resume("9:1:48");
  expect(await held).toBe("9:1:47");
  expect(await model.undoPending(second)).toBeNull();
  model.retirePlacements();
  expect(await model.undoPending(first)).toBeNull();
});

test("a second confirmed placement replaces the first receipt during a held Undo press", async () => {
  const { model, submit, reply, placed } = await undoFixture();
  const first = model.pendingUndo.snapshot()!.id;
  model.acceptedPlacement("9:1:47");
  reply();
  await placed;
  expect(await model.undoPending(first)).toBe("9:1:47");

  let finish!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  model.host.undoHead = async () => "9:1:47";
  model.move(1);
  const next = model.place();
  const second = model.pendingUndo.snapshot()!.id;
  let resume!: (head: string) => void;
  model.host.undoHead = () => new Promise(resolve => { resume = resolve; });
  const held = model.undoPending(second);
  model.acceptedPlacement("9:1:48");
  finish();
  await next;
  resume("9:1:48");
  expect(await held).toBe("9:1:48");
  expect(await model.undoPending(first)).toBeNull();
});

test("a replacement retires the panel's fresh channel and a reopened panel cannot inherit a pending add", async () => {
  const { model, submit } = await fixture();
  const first = model.openPanel();
  model.move(0);
  const add = model.place();
  model.acceptedPlacement("9:1:1", 7);
  await add;
  expect(first.added).toBe(7);
  model.retirePlacements();
  expect(first.added).toBeUndefined();

  let release!: () => void;
  submit.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  model.move(1);
  const pending = model.place();
  model.closePanel();
  const reopened = model.openPanel();
  model.acceptedPlacement("9:1:2", 8);
  release();
  await pending;
  expect(reopened.added).toBeUndefined();
});
