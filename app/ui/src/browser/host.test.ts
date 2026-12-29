import { afterEach, expect, test, vi } from "vitest";
import type { invokeCommand } from "../api/ipc";
import type { LibrarySnapshot } from "../api/generated/contract";
import { BrowserModel } from "./browser";
import { placementHost, type PlacementPort } from "./host";
import { nativeLibrary } from "./native";
import { PlacementDrag, type Destination } from "./placement";

afterEach(() => { vi.useRealTimers(); });

async function fixture() {
  vi.useFakeTimers();
  const project = { generation: 9, replacements: 2 };
  const folder: LibrarySnapshot["folders"][number] = {
    id: 8, revision: "9007199254740993", status: "ready", sounds: 2, name: "Pack", limits: [], unreadable: 0, scanned: null,
  };
  const hits = ["Kick", "Hat"].map((name, i) => ({ id: String(i).padStart(32, "0"), name, folder: "Kit" }));
  const invoke = vi.fn(async (cmd: string) => {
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
  const host = placementHost({ waiting, submit, current }, library);
  const model = new BrowserModel(host);
  const close = model.connect();
  await vi.advanceTimersByTimeAsync(0);
  return { model, host, project, folder, waiting, submit, current, close, invoke };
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
  await model.place(request);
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
