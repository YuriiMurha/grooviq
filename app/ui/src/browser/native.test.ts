import { afterEach, expect, test, vi } from "vitest";
import type { invokeCommand } from "../api/ipc";
import type { LibraryFolder, LibrarySnapshot } from "../api/generated/contract";
import { nativeLibrary, settledWaiting } from "./native";

afterEach(() => { vi.useRealTimers(); });

function snapshot(status: LibraryFolder["status"] = "ready", revision = "9007199254740993"): LibrarySnapshot {
  return {
    restoring: false, ticket: "9007199254741000", notice: null,
    folders: [{ id: 8, name: "Kit", revision, status, sounds: 15, scanned: null, unreadable: 0, limits: [] }],
  };
}

function pending() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  vi.useFakeTimers();
  const invoke = vi.fn().mockResolvedValue(snapshot());
  const host = nativeLibrary(invoke as typeof invokeCommand);
  const update = vi.fn();
  const close = host.watch(update);
  const sound = { root: 8, revision: 1, id: "0123456789abcdef0123456789abcdef" };
  return { host, invoke, update, close, sound };
}

test("only an open active folder polls, including cache restore and stalled reads", async () => {
  const { host, update, invoke, close } = fixture();
  await vi.advanceTimersByTimeAsync(1000);
  expect(invoke).toHaveBeenCalledTimes(1);
  host.setOpen(false);
  invoke.mockResolvedValueOnce({ ...snapshot(), restoring: true, folders: [] });
  host.setOpen(true);
  await vi.advanceTimersByTimeAsync(249);
  expect(update).toHaveBeenCalledTimes(1);
  invoke.mockResolvedValueOnce(snapshot("notAnswering"));
  await vi.advanceTimersByTimeAsync(1);
  expect(update.mock.lastCall?.[0][0].status).toBe("stalled");
  host.setOpen(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(invoke).toHaveBeenCalledTimes(3);
  host.setOpen(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(invoke).toHaveBeenCalledTimes(4);
  close();
  await vi.advanceTimersByTimeAsync(500);
  expect(invoke).toHaveBeenCalledTimes(4);
});

test("publish the live list after a cache save failure, with an independent warning", async () => {
  const { host, invoke, update } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(snapshot("saveFailed","9007199254740994"));
  await host.refresh(8);
  const folder = update.mock.lastCall![0][0];
  expect(folder.status).toBe("ready");
  expect(folder.sounds).toBe(15);
  expect(folder.warning).toBeTruthy();
  expect(folder.revision).toBe(2);
  expect(invoke.mock.calls.map(args => args[0])).toEqual(["library_folders", "library_refresh", "library_folders"]);
});

test("never round a revision or send display labels as authority", async () => {
  const { host, invoke, sound } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockResolvedValueOnce({ kind: "audio", peaks: [1], seconds: 1 });
  const selected = { ...sound, name: "Kick", folder: "Pack" };
  await host.describe(selected);
  expect(invoke.mock.lastCall).toEqual(["library_describe", { ...sound, revision: "9007199254740993" }]);
  invoke.mockResolvedValueOnce({ hits: [{ id: sound.id, name: "Kick", folder: "Pack" }], next: 237, revision: "9007199254740993" });
  const result = await host.search({ root: 8, revision: 1, category: "Drums", text: "kick", start: 6 });
  expect(result).toEqual({ hits: [selected], next: 237 });
});

test("a stale answer refreshes the revision before rejection and old local IDs cannot start reads", async () => {
  const { host, invoke, update, sound } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockRejectedValueOnce("stale").mockResolvedValue(snapshot("ready", "9007199254740992"));
  await expect(host.contains(sound)).rejects.toBe("stale");
  expect(update.mock.lastCall?.[0][0].revision).toBe(2);
  await expect(host.describe(sound)).rejects.toBe("stale");
  expect(invoke.mock.calls.some(args => args[0] === "library_describe")).toBe(false);
  invoke.mockImplementationOnce(() => { throw "busy"; });
  await expect(host.describe({ ...sound, revision: 2 })).rejects.toBe("busy");
});

test("a late start or stop cannot retire the new voice, including after reload", async () => {
  const { host, invoke, sound, close } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  const old = pending();
  const current = pending();
  invoke.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const first = host.preview(sound, 1);
  const next = host.preview(sound, 2);
  old.resolve();
  await first;
  host.stop(1);
  expect(invoke.mock.calls.map(args => args[0])).toEqual(["library_folders", "library_preview", "library_preview"]);
  close();
  expect(invoke.mock.lastCall).toEqual(["library_stop", { ticket: "9007199254741002" }]);
  current.resolve();
  await next;
});

test("preview busy and timeout notices are distinct and never include raw errors", async () => {
  const { host, invoke, sound, update } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  const notices = new Set<string>();
  for (const reason of ["busy", "timeout"]) {
    invoke.mockRejectedValueOnce(reason);
    await host.preview(sound, 1);
    expect(update.mock.lastCall?.[1]).toBeTruthy();
    notices.add(update.mock.lastCall?.[1]);
  }
  expect(notices.size).toBe(2);
});

test("only the settled choice reaches the rack and a clear revokes pending work", () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const host = settledWaiting<number>(publish);
  for (let i = 0; i < 30; i++) {
    host.waiting(i);
    vi.advanceTimersByTime(20);
  }
  vi.advanceTimersByTime(120);
  expect(publish.mock.calls).toEqual([[29]]);
  host.waiting(30);
  host.flush();
  host.waiting(31);
  host.waiting(null);
  vi.advanceTimersByTime(120);
  expect(publish.mock.calls).toEqual([[29], [30], [null]]);
});

test("teardown and a later folder operation fence old snapshots", async () => {
  const { host, invoke, close, update } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  let deliver!: (snapshot: LibrarySnapshot) => void;
  invoke.mockResolvedValueOnce(null).mockReturnValueOnce(new Promise<LibrarySnapshot>(resolve => { deliver = resolve; }));
  const refresh = host.refresh(8);
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...snapshot(), folders: [], notice: "cacheCleanup" });
  await host.remove(8);
  expect(update.mock.lastCall?.[0]).toEqual([]);
  expect(update.mock.lastCall?.[1]).toBeTruthy();
  close();
  deliver(snapshot("scanning"));
  await refresh;
  expect(update).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("filter pages keep the native cursor and a scan starts polling after choose", async () => {
  const { host, invoke, sound } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(snapshot("queued")).mockResolvedValueOnce(snapshot("scanning"));
  await host.choose();
  await vi.advanceTimersByTimeAsync(500);
  expect(invoke.mock.calls.map(args => args[0])).toEqual(["library_folders", "library_choose", "library_folders", "library_folders", "library_folders"]);
  invoke.mockResolvedValueOnce({ revision: "9007199254740993", next: null, hits: [] });
  await host.search({ ...sound, category: "Bass", text: "sub", start: 307 });
  expect(invoke.mock.lastCall?.[1]).toEqual({ root: 8, revision: "9007199254740993", category: "Bass", text: "sub", start: 307 });
});
