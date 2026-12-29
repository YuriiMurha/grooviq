import { afterEach, expect, test, vi } from "vitest";
import type { invokeCommand } from "../api/ipc";
import type { LibraryFolder, LibrarySnapshot } from "../api/generated/contract";
import { nativeLibrary } from "./native";

afterEach(() => { vi.useRealTimers(); });

function snapshot(status: LibraryFolder["status"] = "ready", revision = "9007199254740993"): LibrarySnapshot {
  return {
    restoring: false, ticket: "0", notice: null,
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
  await vi.advanceTimersByTimeAsync(250);
  expect(invoke).toHaveBeenCalledTimes(4);
  host.setOpen(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(invoke).toHaveBeenCalledTimes(4);
  host.setOpen(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(invoke).toHaveBeenCalledTimes(5);
  close();
  await vi.advanceTimersByTimeAsync(500);
  expect(invoke).toHaveBeenCalledTimes(5);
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
  expect(invoke.mock.lastCall).toEqual(["library_stop", { ticket: "2" }]);
  current.resolve();
  await next;
});

test("preview busy and timeout notices are distinct and never include raw errors", async () => {
  const { host, invoke, sound, update } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  const notices = new Set<string>();
  for (const reason of ["busy", "memoryFull", "timeout", "noDevice", "missing"]) {
    invoke.mockRejectedValueOnce(reason);
    await host.preview(sound, 1);
    expect(update.mock.lastCall?.[1]).toBeTruthy();
    notices.add(update.mock.lastCall?.[1]);
  }
  expect(notices.size).toBe(5);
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
  deliver(snapshot("scanning"));
  await refresh;
  expect(update).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  close();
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

test("failed first load publishes a notice and retries with capped backoff that resets on success", async () => {
  vi.useFakeTimers();
  const invoke = vi.fn().mockRejectedValue("failure");
  const host = nativeLibrary(invoke as typeof invokeCommand);
  const update = vi.fn();
  host.watch(update);
  await vi.advanceTimersByTimeAsync(0);
  expect(update.mock.lastCall?.[0]).toEqual([]);
  expect(update.mock.lastCall?.[1]).toBeTruthy();
  let requests = 1;
  for (const delay of [500, 1000, 2000, 5000, 5000]) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(invoke).toHaveBeenCalledTimes(requests);
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenCalledTimes(++requests);
  }
  invoke.mockResolvedValueOnce(snapshot("scanning"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(update.mock.lastCall?.[1]).toBeUndefined();
  await vi.advanceTimersByTimeAsync(250);
  expect(update.mock.lastCall?.[0][0].id).toBe(8);
  expect(update.mock.lastCall?.[1]).toBeTruthy();
  invoke.mockResolvedValueOnce(snapshot());
  await vi.advanceTimersByTimeAsync(500);
  expect(update.mock.lastCall?.[1]).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

test("closing the panel cancels a pending retry and reopening fetches immediately", async () => {
  const { host, invoke } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockResolvedValueOnce(null).mockRejectedValueOnce("failed");
  await host.refresh(8);
  host.setOpen(false);
  await vi.advanceTimersByTimeAsync(10000);
  expect(invoke).toHaveBeenCalledTimes(3);
  host.setOpen(true);
  expect(invoke).toHaveBeenCalledTimes(4);
});

test("command and preview notices outlast polls until the next action restores the list notice", async () => {
  const { host, invoke, update, sound } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockResolvedValue({ ...snapshot("scanning"), notice: "cacheCleanup" });
  invoke.mockRejectedValueOnce("tooManyFolders");
  await host.choose();
  const failed = update.mock.lastCall?.[1];
  expect(failed).toBeTruthy();
  await vi.advanceTimersByTimeAsync(1000);
  expect(update.mock.lastCall?.[1]).toBe(failed);
  invoke.mockRejectedValueOnce("busy");
  await host.preview(sound, 1);
  const busy = update.mock.lastCall?.[1];
  expect(busy).toBeTruthy();
  expect(busy).not.toBe(failed);
  await vi.advanceTimersByTimeAsync(1000);
  expect(update.mock.lastCall?.[1]).toBe(busy);
  const play = pending();
  invoke.mockReturnValueOnce(play.promise);
  const result = host.preview(sound, 2);
  const list = update.mock.lastCall?.[1];
  expect(list).toBeTruthy();
  expect(list).not.toBe(busy);
  expect(list).not.toBe(failed);
  play.resolve();
  await result;
  await host.cancel(8);
  expect(update.mock.lastCall?.[1]).toBe(list);
});

test("a superseded preview is silent and a late failure cannot replace a newer notice", async () => {
  const { host, invoke, sound, update } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockRejectedValueOnce("superseded");
  await expect(host.preview(sound, 1)).resolves.toBeUndefined();
  expect(update.mock.lastCall?.[1]).toBeUndefined();
  let fail!: (reason: string) => void;
  invoke.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const old = host.preview(sound, 2);
  invoke.mockRejectedValueOnce("tooManyFolders");
  await host.choose();
  const notice = update.mock.lastCall?.[1];
  fail("busy");
  await old;
  expect(update.mock.lastCall?.[1]).toBe(notice);
});

test("reject a search page for a different revision even when the local token did not change", async () => {
  const { host, invoke } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockResolvedValueOnce({ revision: "9007199254740992", hits: [], next: null });
  await expect(host.search({ root: 8, revision: 1, category: "All", text: "", start: 0 })).rejects.toBe("stale");
});

test("a worker failure is a failed scan and unreadable entries carry their own warning", async () => {
  const { host, invoke, update } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  const list = snapshot("workerFailed");
  invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(list);
  await host.refresh(8);
  expect(update.mock.lastCall?.[0][0].status).toBe("failed");
  const partial = snapshot();
  partial.folders[0].unreadable = 2;
  invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(partial);
  await host.refresh(8);
  expect(update.mock.lastCall?.[0][0].warning).toBeTruthy();
});

test("a reload stops the previous ticket once and later snapshots raise the floor without stopping", async () => {
  vi.useFakeTimers();
  const first = { ...snapshot("queued"), ticket: "9007199254741000" };
  const later = { ...snapshot(), ticket: "9007199254741010" };
  const invoke = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(null).mockResolvedValueOnce(later);
  const host = nativeLibrary(invoke as typeof invokeCommand);
  host.watch(vi.fn());
  await vi.advanceTimersByTimeAsync(250);
  expect(invoke.mock.calls).toEqual([["library_folders"], ["library_stop", { ticket: first.ticket }], ["library_folders"]]);
  const play = pending();
  invoke.mockReturnValueOnce(play.promise).mockResolvedValueOnce(null);
  const result = host.preview({ root: 8, id: "sound", revision: 1 }, 7);
  expect(invoke.mock.lastCall?.[1].ticket).toBe("9007199254741011");
  host.setOpen(false);
  expect(invoke.mock.lastCall).toEqual(["library_stop", { ticket: "9007199254741011" }]);
  play.resolve();
  await result;
});

test.each(["before", "after"] as const)("a closed panel stops the old page even when closed %s watch", async order => {
  vi.useFakeTimers();
  const invoke = vi.fn().mockResolvedValue({ ...snapshot("scanning"), ticket: "17" });
  const host = nativeLibrary(invoke as typeof invokeCommand);
  if (order === "before") host.setOpen(false);
  const update = vi.fn();
  host.watch(update);
  if (order === "after") host.setOpen(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(invoke.mock.calls).toEqual([["library_folders"], ["library_stop", { ticket: "17" }]]);
  expect(update).not.toHaveBeenCalled();
  host.setOpen(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "library_stop")).toHaveLength(1);
});

test("an overtaken first answer stops the old ticket without publishing its list", async () => {
  vi.useFakeTimers();
  let deliver!: (value: LibrarySnapshot) => void;
  let newer!: (value: LibrarySnapshot) => void;
  const invoke = vi.fn().mockReturnValueOnce(new Promise<LibrarySnapshot>(resolve => { deliver = resolve; }))
    .mockReturnValueOnce(new Promise<LibrarySnapshot>(resolve => { newer = resolve; }));
  const update = vi.fn();
  const host = nativeLibrary(invoke as typeof invokeCommand);
  host.watch(update);
  host.setOpen(false);
  host.setOpen(true);
  // Both requests are in flight. Settle the retired one first.
  deliver({ ...snapshot("scanning"), ticket: "10" });
  newer({ ...snapshot(), ticket: "11" });
  await vi.advanceTimersByTimeAsync(0);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "library_stop")).toEqual([["library_stop", { ticket: "10" }]]);
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.lastCall?.[0][0].status).toBe("ready");
});

test.each(["late poll", "stale preview", "closed", "disposed", "unknown folder", "non-string failure", "ended preview"])(
  "adapter guard · %s", async scenario => {
    const { host, invoke, sound, update, close } = fixture();
    await vi.advanceTimersByTimeAsync(0);
    if (scenario === "late poll") {
      let fail!: () => void;
      invoke.mockResolvedValueOnce(null).mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject("failed"); }));
      const old = host.refresh(8);
      await vi.advanceTimersByTimeAsync(0);
      await host.cancel(8);
      fail();
      await old;
      expect(update.mock.lastCall?.[1]).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } else if (scenario === "closed" || scenario === "disposed") {
      let fail!: () => void;
      invoke.mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject("invalidFolder"); }));
      const pending = host.choose();
      if (scenario === "closed") host.setOpen(false);
      else { close(); host.watch(update); }
      fail();
      await pending;
      expect(update.mock.lastCall?.[1]).toBeUndefined();
    } else if (scenario === "stale preview") {
      invoke.mockRejectedValueOnce("stale");
      await expect(host.preview(sound, 1)).resolves.toBeUndefined();
      expect(update.mock.lastCall?.[1]).toBeTruthy();
    } else if (scenario === "unknown folder") {
      invoke.mockRejectedValueOnce("unknownFolder").mockResolvedValueOnce({ ...snapshot(), folders: [] });
      await expect(host.contains(sound)).rejects.toBe("unknownFolder");
      expect(update.mock.lastCall?.[0]).toEqual([]);
    } else if (scenario === "non-string failure") {
      invoke.mockRejectedValueOnce(new Error("failure"));
      await host.choose();
      expect(update.mock.lastCall?.[1]).toBeTruthy();
    } else {
      await host.preview(sound, 5);
      host.stop(5);
      expect(invoke.mock.calls.some(([cmd]) => cmd === "library_stop")).toBe(false);
    }
  },
);

test("a failed preview stop is distinct from a failed load", async () => {
  const { host, invoke, update, sound } = fixture();
  await vi.advanceTimersByTimeAsync(0);
  const voice = pending();
  invoke.mockReturnValueOnce(voice.promise).mockRejectedValueOnce("workerFailed");
  const playing = host.preview(sound, 1);
  host.stop(1);
  await vi.advanceTimersByTimeAsync(0);
  const stop = update.mock.lastCall?.[1];
  voice.resolve();
  await playing;
  invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...snapshot(), notice: "workerFailed" });
  await host.refresh(8);
  expect(stop).toBeTruthy();
  expect(update.mock.lastCall?.[1]).toBeTruthy();
  expect(stop).not.toBe(update.mock.lastCall?.[1]);
});
