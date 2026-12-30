import { afterEach, expect, test, vi } from "vitest";
import type { invokeCommand } from "../api/ipc";
import { BrowserModel, limitQuery, nameParts, pageSize, peakHeight, soundName, visibleRange, type BrowserHost, type Folder, type Page, type Sound } from "./browser";
import { folderAction } from "./folderHelp";
import { placementHost } from "./host";
import { nativeLibrary } from "./native";

afterEach(() => { vi.useRealTimers(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const folder: Folder = { id: 8, revision: 1, name: "Kit", sounds: 40000, status: "ready" };
  let update!: Parameters<BrowserHost["watch"]>[0];
  const searches: { start: number; reply: ReturnType<typeof deferred<Page>> }[] = [];
  const plays: { sound: Sound; ticket: number; reply: ReturnType<typeof deferred<void>> }[] = [];
  const stops: number[] = [];
  const placements: string[] = [];
  const place = deferred<void>();
  const waiting: (Sound | null)[] = [];
  const report = vi.fn();
  const host: BrowserHost = {
    current: () => ({ generation: 1, replacements: 0 }), report,
    watch(next) { update = next; update([folder]); return () => {}; },
    choose: async () => {}, refresh: async () => {}, cancel: async () => {}, remove: async () => {},
    search(query) {
      const reply = deferred<Page>();
      searches.push({ start: query.start, reply });
      return reply.promise;
    },
    contains: async () => true,
    describe: async () => "online",
    preview(sound, ticket) {
      const reply = deferred<void>();
      plays.push({ sound: { ...sound, name: "Kick", folder: "Pack" }, ticket, reply });
      return reply.promise;
    },
    stop(ticket) { stops.push(ticket); },
    waiting(sound) { waiting.push(sound); },
    place(sound) { placements.push(sound.id); return place.promise; },
  };
  const row = (n: number): Sound => ({ id: String(n), name: "Kick", folder: "Pack", root: folder.id, revision: 1 });
  const first = Array.from({ length: pageSize }, (_, i) => row(i));
  const model = new BrowserModel(host);
  const close = model.connect();
  return { folder, update, row, first, model, searches, plays, stops, placements, waiting, place, close, report };
}

test("putting a sound back silences it and discards the pick without placing it", async () => {
  const f = fixture();
  const sound = f.row(1);
  f.model.listen(sound);
  f.model.putBack(sound);
  f.plays[0].reply.reject(new Error());
  await Promise.resolve();
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.model.card).toBeUndefined();
  expect(f.waiting).toEqual([sound, null]);
  expect(f.model.error).toBe("");
  expect(f.placements).toEqual([]);
});

test("putting back a stale rack pick leaves a newer audition alone", () => {
  const f = fixture();
  const first = f.row(1);
  const next = f.row(2);
  f.model.listen(first);
  f.model.listen(next);
  f.model.putBack(first);
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.model.selected).toEqual(next);
  expect(f.waiting.at(-1)).toEqual(next);
});

test("late pages and late preview errors cannot replace a newer search or sound", async () => {
  const f = fixture();
  f.model.filter("room");
  f.searches[1].reply.resolve({ hits: [f.row(7), f.row(9)], next: null });
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  expect(f.model.count).toBe(2);
  f.model.move(0);
  f.model.move(1);
  f.plays[0].reply.reject(new Error());
  await Promise.resolve();
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.model.selected?.id).toBe("9");
  expect(f.model.playing).toBe(true);
  expect(f.model.error).toBe("");
  f.model.audition(1, true);
  expect(f.model.playing).toBe(false);
  expect(f.model.selected?.id).toBe("9");
});

test("filtered paging follows the source cursor and only the last arrow previews", async () => {
  const f = fixture();
  f.model.filter("", "Bass");
  f.searches[1].reply.resolve({ hits: f.first, next: 3482 });
  await Promise.resolve();
  f.model.range(119, 128);
  expect(f.searches[2].start).toBe(3482);
  f.searches[2].reply.resolve({ hits: [f.row(3484)], next: null });
  await Promise.resolve();
  f.model.move(128);
  expect(f.plays[0].sound.id).toBe("3484");
  f.model.filter("", "All");
  f.model.move(39999);
  f.model.move(39998);
  const start = f.searches.at(-1)!.start;
  f.searches.at(-1)!.reply.resolve({ hits: Array.from({ length: 40000 - start }, (_, i) => f.row(i + start)), next: null });
  await Promise.resolve();
  expect(f.plays.map(p => p.sound.id)).toEqual(["3484", "39998"]);
});

test("a rescan retires pages and refreshes the waiting reference without interrupting playback", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(0);
  f.update([{ ...f.folder, revision: 2 }]);
  expect(f.stops).toEqual([]);
  expect(f.model.playing).toBe(true);
  expect(f.model.row(0)).toBeUndefined();
  expect(f.model.unavailable).toBe(true);
  await Promise.resolve();
  expect(f.model.selected).toEqual({ ...f.row(0), revision: 2 });
  expect(f.waiting.at(-1)).toEqual(f.model.selected);
  expect(f.model.canPlace).toBe(true);
  expect(f.model.playing).toBe(true);
  expect(f.plays).toHaveLength(1);
  expect(f.stops).toEqual([]);
  f.plays[0].reply.resolve();
  await Promise.resolve();
  expect(f.model.playing).toBe(false);
  expect(f.model.selected?.revision).toBe(2);
  f.close();
  f.searches[1].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  expect(f.model.row(0)).toBeUndefined();
});

test("a removed file leaves the rack but keeps its Stop control until natural completion", async () => {
  const f = fixture();
  f.model.listen(f.row(1));
  f.model.host.contains = async () => false;
  f.update([{ ...f.folder, revision: 2 }]);
  await Promise.resolve();
  expect(f.model.selected).toBeUndefined();
  expect(f.waiting.at(-1)).toBeNull();
  expect(f.model.canPlace).toBe(false);
  expect(f.model.card).toEqual(f.row(1));
  expect(f.model.playing).toBe(true);
  expect(f.stops).toEqual([]);
  f.plays[0].reply.resolve();
  await Promise.resolve();
  expect(f.model.playing).toBe(false);
  expect(f.model.card).toBeUndefined();
  expect(f.stops).toEqual([]);
});

test("removing the folder stops even a voice whose file already left the list", async () => {
  const f = fixture();
  f.model.listen(f.row(1));
  f.model.host.contains = async () => false;
  f.update([{ ...f.folder, revision: 2 }]);
  await Promise.resolve();
  f.update([]);
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.model.playing).toBe(false);
  expect(f.model.card).toBeUndefined();
});

test("an unplugged drive keeps playing until its folder is removed", () => {
  const f = fixture();
  f.model.listen(f.row(1));
  f.update([{ ...f.folder, status: "missing" }]);
  expect(f.model.playing).toBe(true);
  expect(f.model.canPlace).toBe(false);
  expect(f.stops).toEqual([]);
  f.update([]);
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.waiting.at(-1)).toBeNull();
});

test("placing clears the waiting sound but leaves the playing ticket available to Stop", async () => {
  const f = fixture();
  f.model.listen(f.row(1));
  const placed = f.model.place();
  f.place.resolve();
  await placed;
  expect(f.waiting.at(-1)).toBeNull();
  expect(f.model.card).toEqual(f.row(1));
  expect(f.model.canPlace).toBe(false);
  expect(f.stops).toEqual([]);
  f.model.stop();
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.model.card).toBeUndefined();
});

test("two deliberate placements of the same pick survive a later selection", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(0);
  const placed = f.model.place();
  const second = f.model.place();
  expect(f.placements).toEqual(["0"]);
  f.model.move(1);
  f.place.resolve();
  await Promise.all([placed, second]);
  expect(f.placements).toEqual(["0", "0"]);
  expect(f.model.selected?.id).toBe("1");
});

test("the render window stays bounded at either end of a large folder", () => {
  for (const pitch of [34, 50]) {
    const count = 40000;
    for (const top of [0, 100000, count * pitch - 500]) {
      const { first, end } = visibleRange(count, top, 500, pitch);
      expect(end - first).toBeLessThanOrEqual(Math.ceil(500 / pitch) + 3);
      expect(first * pitch).toBeLessThanOrEqual(top);
      expect(end * pitch).toBeGreaterThanOrEqual(top + 500);
    }
  }
});

test("stopping while a page is loading prevents delayed playback", async () => {
  const f = fixture();
  f.model.move(0);
  expect(f.model.auditionPending).toBe(true);
  f.model.stop();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  expect(f.plays).toHaveLength(0);
});

test("reselecting the same sound during placement keeps the new audition alive", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(0);
  const added = f.model.place();
  f.model.audition(0);
  f.place.resolve();
  await added;
  expect(f.model.playing).toBe(true);
  expect(f.model.selected?.id).toBe("0");
});

test("sound names keep variant suffixes and only strip known file extensions", () => {
  expect(soundName("Kit.v2 - 03_C#.AIFF")).toBe("Kit.v2 - 03_C#");
  expect(soundName("Hat.wav.bak")).toBe("Hat.wav.bak");
  expect(nameParts("Kick")).toEqual(["", "Kick"]);
  expect(nameParts("Take_Jazz_e\u0301_007_F#")).toEqual(["Take_Jazz_", "e\u0301_007_F#"]);
  expect(nameParts("Drums_🥁_123_C#")).toEqual(["Drums_", "🥁_123_C#"]);
});

test("disconnect stops the live ticket and ignores outstanding results", async () => {
  const f = fixture();
  f.model.listen(f.row(0));
  f.close();
  expect(f.stops).toEqual([f.plays[0].ticket]);
  f.plays[0].reply.reject("online");
  await Promise.resolve();
  expect(f.model.error).toBe("");
  expect(f.waiting.at(-1)).toBeNull();
});

test("a stale page failure is ignored and a successful retry retires the error", async () => {
  const f = fixture();
  f.model.filter("hat");
  f.searches[0].reply.reject("late");
  await Promise.resolve();
  expect(f.model.error).toBe("");
  f.searches[1].reply.reject("read");
  await Promise.resolve();
  expect(f.model.error).toBeTruthy();
  f.model.range(0, 10);
  f.searches[2].reply.resolve({ hits: [f.row(45)], next: null });
  await Promise.resolve();
  expect(f.model.error).toBe("");
});

test("paging keeps the visible page and at most three others", async () => {
  const f = fixture();
  for (let i = 0; i < 8; i++) {
    const start = i * pageSize;
    f.model.range(start, start + 10);
    f.searches.at(-1)!.reply.resolve({ hits: [f.row(start)], next: start + pageSize });
    await Promise.resolve();
    expect(f.model.row(start)?.id).toBe(String(start));
    expect(Array.from({ length: 8 }, (_, j) => f.model.row(j * pageSize)).filter(Boolean).length).toBeLessThanOrEqual(4);
  }
  expect(f.model.row(0)).toBeUndefined();
});

test("a missing drive blocks audition and placement even in a different folder", async () => {
  const f = fixture();
  const other = { ...f.folder, id: 9 };
  f.update([{ ...f.folder, status: "missing" }, other]);
  f.model.listen(f.row(7));
  f.model.selectFolder(other.id);
  await f.model.place();
  expect(f.plays).toHaveLength(0);
  expect(f.placements).toHaveLength(0);
  expect(f.model.selectedFolder?.status).toBe("missing");
  f.update([other]);
  expect(f.waiting.at(-1)).toBeNull();
});

test("clicking another row switches the live ticket", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.audition(0, true);
  f.model.audition(1, true);
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.plays.map(p => p.sound.id)).toEqual(["0", "1"]);
  expect(f.model.playing).toBe(true);
});

test("search, category, folder and offline changes preserve the pick until confirmed gone", async () => {
  const f = fixture();
  const other = { ...f.folder, id: 9 };
  f.update([f.folder, other]);
  f.model.listen(f.row(0));
  f.model.filter("other");
  expect(f.stops).toEqual([f.plays[0].ticket]);
  f.model.filter("", "Bass");
  f.model.selectFolder(other.id);
  f.update([{ ...f.folder, status: "missing" }, other]);
  expect(f.waiting).toEqual([f.row(0)]);
  expect(f.model.selected).toEqual(f.row(0));
  f.model.host.contains = async () => false;
  f.update([{ ...f.folder, revision: 2 }, other]);
  await Promise.resolve();
  expect(f.model.selected).toBeUndefined();
  expect(f.waiting.at(-1)).toBeNull();
});

test("a late absence check cannot clear a newer pick", async () => {
  const f = fixture();
  const check = deferred<boolean>();
  f.model.host.contains = () => check.promise;
  f.model.listen(f.row(0));
  f.update([{ ...f.folder, revision: 2 }]);
  const next = { ...f.row(1), revision: 2 };
  f.model.listen(next);
  check.resolve(false);
  await Promise.resolve();
  expect(f.waiting.at(-1)).toEqual(next);
});

test("search Enter always auditions and list Enter only adds the card", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.enter(true);
  f.model.enter(true);
  expect(f.plays).toHaveLength(2);
  f.model.move(39999);
  f.model.stop();
  const start = f.searches[1].start;
  f.searches[1].reply.resolve({ hits: Array.from({ length: 40000 - start }, (_, i) => f.row(start + i)), next: null });
  await Promise.resolve();
  expect(f.model.selected?.id).toBe("0");
  f.model.enter();
  expect(f.placements).toEqual([]);
  expect(f.plays.at(-1)?.sound.id).toBe("39999");
  f.model.enter();
  expect(f.placements).toEqual(["39999"]);
});

test("cloud failures keep the reference and an explicit gone clears it", async () => {
  const f = fixture();
  f.model.listen(f.row(0));
  f.plays[0].reply.reject("online");
  await Promise.resolve();
  expect(f.model.error).toBeTruthy();
  await f.model.place();
  expect(f.placements).toEqual([]);
  f.model.listen(f.row(1));
  const placed = f.model.place();
  f.place.reject("online");
  await placed;
  expect(f.model.error).toBeTruthy();
  expect(f.waiting).toEqual([f.row(0), f.row(1)]);
  expect(f.model.canPlace).toBe(false);
  f.model.listen(f.row(0));
  f.plays[2].reply.reject("gone");
  await Promise.resolve();
  expect(f.waiting.at(-1)).toBeNull();
});

test("thirty held moves play only the last row, on release or after 120 ms", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  for (let i = 0; i < 30; i++) {
    f.model.move(i, true);
    vi.advanceTimersByTime(30);
  }
  expect(f.plays).toHaveLength(0);
  f.model.release();
  vi.advanceTimersByTime(120);
  expect(f.plays.map(p => p.sound.id)).toEqual(["29"]);
  f.model.move(30, true);
  vi.advanceTimersByTime(119);
  expect(f.plays).toHaveLength(1);
  vi.advanceTimersByTime(1);
  f.model.release();
  expect(f.plays.map(p => p.sound.id)).toEqual(["29", "30"]);
  f.model.move(31, true);
  f.model.stop();
  vi.advanceTimersByTime(120);
  expect(f.plays).toHaveLength(2);
});

test("three reads maximum, newest visible first, shared card and revision-aware cache", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const reads: string[] = [];
  const gate = deferred<"online">();
  f.model.host.describe = sound => { reads.push(sound.id); return gate.promise; };
  const details = f.model.details;
  const leave = f.first.slice(0, 12).map(row => details.request(row));
  vi.advanceTimersByTime(59);
  expect(reads).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(reads).toEqual(["11", "10", "9"]);
  leave.forEach(stop => stop());
  for (let n = 12; n < 39999; n++) details.request(f.row(n))();
  const last = f.row(39999);
  details.request(last);
  details.request(last);
  vi.advanceTimersByTime(60);
  expect(reads).toHaveLength(3);
  gate.resolve("online");
  await vi.runAllTimersAsync();
  expect(reads).toEqual(["11", "10", "9", "39999"]);
  expect(details.get(last)).toBe("online");
  expect(details.get({ ...last, revision: 2 })).toBeUndefined();
  expect(details.get({ ...last, root: 9 })).toBeUndefined();
  details.request(last);
  vi.advanceTimersByTime(60);
  expect(reads).toHaveLength(4);
});

test("preserve RTL runs, intact words at full width and UTF-8 search boundaries", () => {
  const rtl = "תוף בס עמוק ארוך 01";
  expect(nameParts(rtl)).toEqual([rtl, ""]);
  const name = "808 Glide - Velvet Floor 01 Cmin";
  const parts = nameParts(name);
  expect(parts.join("")).toBe(name);
  expect(parts[1]).toBe("01 Cmin");
  expect(nameParts("Break [92] - Swinging Floor 12")[1]).toBe("Floor 12");
  expect(limitQuery("音".repeat(86))).toBe("音".repeat(85));
  expect(limitQuery("a".repeat(252) + "🥁b")).toBe("a".repeat(252) + "🥁");
  expect(limitQuery("a".repeat(253) + "🥁")).toBe("a".repeat(253));
  expect(peakHeight([NaN, Infinity, -0.5], 0, 3)).toBe(5.5);
});

test("a missing description can revoke its own waiting sound but not a later pick", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const gone = new Set(["0", "1"]);
  f.model.host.describe = async sound => {
    if (gone.delete(sound.id)) throw "gone";
    return "unreadable";
  };
  f.model.listen(f.row(1));
  f.model.details.request(f.row(0));
  await vi.advanceTimersByTimeAsync(60);
  expect(f.model.selected).toEqual(f.row(1));
  f.model.details.request(f.row(1));
  await vi.advanceTimersByTimeAsync(60);
  expect(f.model.selected).toBeUndefined();
});

test("the detail cache retires older screens and keeps a mounted card", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const details = f.model.details;
  const read = vi.spyOn(f.model.host, "describe");
  details.request(f.row(0));
  for (let first = 1; first < 200; first += 10) {
    const leave = Array.from({ length: 10 }, (_, n) => details.request(f.row(first + n)));
    await vi.advanceTimersByTimeAsync(60);
    leave.forEach(stop => stop());
  }
  expect(details.get(f.row(0))).toBeDefined();
  expect(details.get(f.row(1))).toBeUndefined();
  expect(details.get(f.row(200))).toBeDefined();
  expect(read.mock.calls.filter(([sound]) => sound.id === "0")).toHaveLength(1);
});

test("failed descriptions stay retryable without spinning or blocking the next visible row", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const card = f.row(7);
  const calls: string[] = [];
  const summary = { seconds: 1, peaks: [0.5] };
  f.model.host.describe = async sound => {
    calls.push(sound.id);
    // A second call succeeds so losing the retry guard fails rather than hanging this test.
    if (sound.id === card.id && calls.filter(id => id === card.id).length === 1) throw "busy";
    return summary;
  };
  f.model.listen(card);
  const details = f.model.details;
  details.request(f.row(2));
  details.request(card);
  const leave = details.request(card);
  await vi.advanceTimersByTimeAsync(500);
  expect(calls).toEqual(["7", "2"]);
  expect(details.get(card)).toBeUndefined();
  expect(f.model.selectedDetail).toBeUndefined();
  expect(f.model.canPlace).toBe(true);
  expect(f.model.selected).toEqual(card);
  details.request(f.row(3));
  await vi.advanceTimersByTimeAsync(60);
  expect(calls).toEqual(["7", "2", "3"]);
  leave();
  details.request(card);
  await vi.advanceTimersByTimeAsync(60);
  expect(calls).toEqual(["7", "2", "3", "7"]);
  expect(f.model.selectedDetail).toEqual(summary);
});

test("an unavailable waiting drive cannot cancel a held move in the current folder", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const missing: Folder = { ...f.folder, id: 9, status: "missing" };
  f.update([f.folder, missing]);
  f.model.listen({ ...f.row(3), root: 9 });
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(4, true);
  f.update([{ ...f.folder, status: "scanning" }, missing]);
  f.model.release();
  expect(f.plays.map(p => p.sound.id)).toEqual(["4"]);
});

test("an update while checking another drive keeps the pending page audition", async () => {
  const f = fixture();
  const second = { ...f.folder, id: 9 };
  f.update([f.folder, second]);
  f.model.listen({ ...f.row(3), root: 9 });
  const check = deferred<boolean>();
  f.model.host.contains = () => check.promise;
  const revised = { ...second, revision: 2 };
  f.update([f.folder, revised]);
  f.model.move(5);
  f.update([f.folder, revised]);
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  expect(f.plays.at(-1)?.sound.id).toBe("5");
  check.resolve(false);
  await Promise.resolve();
  expect(f.model.selected).toEqual(f.row(5));
});

test.each(["online", "unreadable"] as const)("Enter and Add both refuse %s without calling place", async detail => {
  vi.useFakeTimers();
  const f = fixture();
  f.model.host.describe = async () => detail;
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(0);
  expect(f.model.enterAdds).toBe(true);
  f.model.details.request(f.row(0));
  await vi.advanceTimersByTimeAsync(60);
  expect(f.model.canPlace).toBe(false);
  expect(f.model.enterAdds).toBe(false);
  f.model.enter();
  expect(f.placements).toEqual([]);
  expect(f.model.error).toBeTruthy();
  expect(f.report).toHaveBeenCalledWith(expect.objectContaining({ kind: "refused", text: f.model.error }));
});

test("the filtered result size is unknown until the final cursor, even for full pages", async () => {
  const f = fixture();
  expect(f.model.resultSize).toBe(40000);
  f.model.filter("hat");
  f.searches[1].reply.resolve({ hits: f.first, next: 2048 });
  await Promise.resolve();
  expect(f.model.resultSize).toBe(-1);
  f.model.range(120, pageSize);
  f.searches[2].reply.resolve({ hits: f.first.map((_, n) => f.row(n + 2048)), next: null });
  await Promise.resolve();
  expect(f.model.resultSize).toBe(pageSize * 2);
});

test("search Enter always returns to the first result from a later active row", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(15);
  f.model.enter(true);
  expect(f.plays.map(p => p.sound.id)).toEqual(["15", "0"]);
  expect(f.placements).toHaveLength(0);
  expect(f.model.enterAdds).toBe(true);
  f.model.filter("hat");
  expect(f.model.enterAdds).toBe(false);
});

test("switching folders stops the voice but losing the drive during a replay does not", () => {
  const f = fixture();
  const other = { ...f.folder, id: 9 };
  f.update([f.folder, other]);
  f.model.listen(f.row(0));
  f.model.selectFolder(other.id);
  f.model.listen(f.model.selected!);
  expect(f.model.playing).toBe(true);
  f.update([{ ...f.folder, status: "missing" }, other]);
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.model.playing).toBe(true);
  expect(f.model.selected).toEqual(f.row(0));
  f.update([other]);
  expect(f.stops).toEqual(f.plays.map(p => p.ticket));
  expect(f.model.playing).toBe(false);
});

test("a failed membership check leaves the waiting sound intact", async () => {
  const f = fixture();
  f.model.listen(f.row(3));
  f.model.host.contains = async () => { throw "busy"; };
  f.update([{ ...f.folder, revision: 2 }]);
  await Promise.resolve();
  expect(f.model.error).toBeTruthy();
  expect(f.model.selected).toEqual(f.row(3));
  expect(f.waiting).toEqual([f.row(3)]);
  expect(f.model.canPlace).toBe(false);
});

test("drive gone and back starts a new check and ignores the earlier answer", async () => {
  const f = fixture();
  const first = deferred<boolean>();
  const second = deferred<boolean>();
  const contains = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  f.model.host.contains = contains;
  f.model.listen(f.row(7));
  const revised = { ...f.folder, revision: 2 };
  f.update([revised]);
  f.update([revised]);
  expect(contains).toHaveBeenCalledTimes(1);
  f.update([{ ...revised, status: "missing" }]);
  f.update([revised]);
  expect(contains).toHaveBeenCalledTimes(2);
  first.resolve(false);
  await Promise.resolve();
  expect(f.model.selected).toEqual(f.row(7));
  second.resolve(true);
  await Promise.resolve();
  expect(f.waiting.at(-1)).toEqual({ ...f.row(7), revision: 2 });
  expect(f.model.canPlace).toBe(true);
});

test("Escape sees the held-key delay as an audition and preserves the waiting sound", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(3);
  f.model.move(4, true);
  expect(f.model.playing).toBe(false);
  expect(f.model.auditionPending).toBe(true);
  f.model.stop();
  vi.advanceTimersByTime(120);
  expect(f.model.auditionPending).toBe(false);
  expect(f.waiting).toEqual([f.row(3)]);
});

test("holding an arrow at the end neither stops nor replays the last sound", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.model.filter("one");
  f.searches[1].reply.resolve({ hits: [f.row(50)], next: null });
  await Promise.resolve();
  f.model.move(0);
  f.model.move(0, true);
  vi.advanceTimersByTime(120);
  f.model.release();
  expect(f.stops).toEqual([]);
  expect(f.plays).toHaveLength(1);
});

test.each(["downloaded", "online", "unreadable"] as const)("recheck a cloud pick once for row and card · %s", async state => {
  vi.useFakeTimers();
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  const read = vi.fn().mockResolvedValueOnce(state === "unreadable" ? state : "online")
    .mockResolvedValue(state === "downloaded" ? { seconds: 1, peaks: [1] } : state);
  f.model.host.describe = read;
  f.model.move(0);
  f.model.details.request(f.first[0]);
  f.model.details.request(f.first[0]);
  await vi.advanceTimersByTimeAsync(60);
  expect(f.model.canPlace).toBe(false);
  f.model.stop();
  f.model.audition(0, true);
  await vi.advanceTimersByTimeAsync(60);
  expect(read).toHaveBeenCalledTimes(state === "unreadable" ? 1 : 2);
  expect(f.model.canPlace).toBe(state === "downloaded");
  f.model.enter();
  expect(f.placements).toEqual(state === "downloaded" ? ["0"] : []);
});

test("Enter without an active row auditions even when the first hit matches the card", async () => {
  const f = fixture();
  f.model.listen(f.first[0]);
  f.model.filter("kick");
  f.searches[1].reply.resolve({ hits: f.first, next: null });
  await Promise.resolve();
  f.model.enter();
  expect(f.placements).toEqual([]);
  expect(f.plays).toHaveLength(2);
  expect(f.model.enterAdds).toBe(true);
});

test("arrival of a summary notifies subscribers", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const changed = vi.fn();
  f.model.subscribe(changed);
  f.model.details.request(f.first[0]);
  expect(changed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60);
  expect(changed).toHaveBeenCalledTimes(1);
});

test("a held move away from the card hides the placement shortcut", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(0);
  f.model.move(1, true);
  expect(f.model.canPlace).toBe(true);
  expect(f.model.enterAdds).toBe(false);
  f.model.release();
  expect(f.model.enterAdds).toBe(true);
});

test("reusing the same pick clears its previous cloud failure", async () => {
  const f = fixture();
  const sound = f.first[2];
  f.model.listen(sound);
  f.plays[0].reply.reject("online");
  await Promise.resolve();
  expect(f.model.canPlace).toBe(false);
  f.model.listen(sound);
  expect(f.model.canPlace).toBe(true);
});

test("adding another personal folder preserves the current search without a starter pack", () => {
  const { model, folder, update } = fixture();
  model.filter("rim");
  update([folder, { ...folder, id: 9 }]);
  expect(model.text).toBe("rim");
});

test("the first personal folder takes priority without displacing a later starter selection", async () => {
  const { model, folder, update, row, plays, stops } = fixture();
  const starter: Folder = { ...folder, id: 0, name: "Starter sounds", sounds: 8 };
  update([starter]);
  expect(model.folder).toBe(starter);
  model.filter("kick", "Drums");
  model.listen({ ...row(0), root: starter.id });
  expect(model.playing).toBe(true);
  update([folder, starter]);
  expect(stops).toEqual([plays[0].ticket]);
  expect(model.playing).toBe(false);
  expect(model.category).toBe("All");
  expect(model.text).toBe("");
  expect(model.folder).toBe(folder);
  model.selectFolder(0);
  update([{ ...folder, revision: 2 }, starter]);
  expect(model.folder).toBe(starter);
  for (const action of ["remove", "cancel", "refresh"] as const) {
    const invoke = vi.spyOn(model.host, action);
    await model.manage(action);
    expect(invoke).not.toHaveBeenCalled();
  }
  model.selectFolder(folder.id);
  update([starter]);
  expect(model.folder).toBe(starter);
  update([]);
  expect(model.folder).toBeUndefined();
});

test("a lasting list notice leaves a completed empty search actionable", async () => {
  const { model, folder, update, searches } = fixture();
  update([folder], "notice");
  model.filter("absent");
  expect(model.showEmpty).toBe(false);
  searches.at(-1)!.reply.resolve({ hits: [], next: null });
  await Promise.resolve();
  expect(model.alert?.text).toBeTruthy();
  expect(model.showEmpty).toBe(true);
  update([folder], "notice", "choose");
  expect(model.showEmpty).toBe(false);
});

test("a failed search is not an empty result", async () => {
  const { model, searches } = fixture();
  model.filter("absent");
  searches.at(-1)!.reply.reject("failed");
  await Promise.resolve();
  expect(model.loading).toBe(false);
  expect(model.showEmpty).toBe(false);
});

test("only the folder status offers refresh for the current missing folder", async () => {
  const { model, folder, update, row } = fixture();
  const missing = { ...folder, status: "missing" } as const;
  update([missing]);
  model.listen(row(2));
  await model.place();
  expect(model.error).toBeTruthy();
  expect(folderAction(missing)).toBe("refresh");
  expect(model.alert).toBeUndefined();
});

test("a failed placement targets its source even before the list reports a missing drive", async () => {
  const { model, folder, row, place } = fixture();
  model.listen(row(2));
  const result = model.place();
  place.reject({ kind: "library", reason: "missing" });
  await result;
  expect(model.alert).toMatchObject({ action: "refresh", folder });
  expect(model.showFolderControl).toBe(false);
});

test("help for a waiting sound clears on refresh and a stale button cannot refresh again", async () => {
  const { model, folder, update, row } = fixture();
  const missing: Folder = { ...folder, status: "missing" };
  const other = { ...folder, id: 9 };
  update([missing, other]);
  model.listen(row(2));
  model.selectFolder(other.id);
  await model.place();
  const refresh = vi.spyOn(model.host, "refresh");
  const source = model.helpFolder;
  expect(source).toBe(missing);
  expect(model.alert?.action).toBe("refresh");
  expect(model.showFolderControl).toBe(true);
  await model.manage("refresh", source);
  expect(refresh.mock.calls).toEqual([[missing.id]]);
  expect(model.error).toBe("");
  expect(model.alert?.action).toBeUndefined();
  update([{ ...missing, revision: 2 }, other]);
  await model.manage("refresh", source);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(model.folder).toBe(other);
});

test("a rescan retires a placement refusal while browsing another folder", async () => {
  const { model, folder, update, row } = fixture();
  const other = { ...folder, id: 9 };
  update([{ ...folder, status: "missing" }, other]);
  model.listen(row(2));
  model.selectFolder(other.id);
  await model.place();
  expect(model.error).toBeTruthy();
  update([{ ...folder, revision: 2 }, other]);
  expect(model.error).toBe("");
});

test("preview help expires when the source revision changes", () => {
  const { model, folder, update, row } = fixture();
  const sound = row(2);
  update([folder], "notice", sound);
  expect(model.helpFolder).toBe(folder);
  update([{ ...folder, revision: 2 }], "notice", sound);
  expect(model.helpFolder).toBeUndefined();
  expect(model.alert).toBeUndefined();
});

async function invalidFolder() {
  const invoke = vi.fn().mockResolvedValue({ ticket: "0", folders: [], restoring: false, notice: null });
  const model = new BrowserModel(placementHost({
    current: () => null, waiting: vi.fn(), report: vi.fn(), submit: vi.fn(),
  }, nativeLibrary(invoke as typeof invokeCommand)));
  model.connect();
  invoke.mockRejectedValueOnce("invalidFolder");
  await model.manage("choose");
  return model;
}

test("a rejected folder choice offers another choice", async () => {
  const model = await invalidFolder();
  expect(model.alert?.text).toBeTruthy();
  expect(model.alert?.action).toBe("choose");
});

test("choosing again removes the previous action as soon as the picker opens", async () => {
  const model = await invalidFolder();
  expect(model.alert?.action).toBe("choose");
  const pending = model.manage("choose");
  expect(model.alert?.text).toBeFalsy();
  expect(model.alert?.action).toBeUndefined();
  await pending;
});

test("a stalled scan still offers cancellation", () => {
  const { folder } = fixture();
  expect(folderAction({ ...folder, status: "stalled" })).toBe("cancel");
});

test("a limited scan offers a new folder instead of an empty result", () => {
  const { model, folder, update } = fixture();
  const limited = { ...folder, sounds: 0, limits: ["depth"], warning: "partial" };
  update([limited]);
  expect(folderAction(limited)).toBe("choose");
  expect(model.showEmpty).toBe(false);
});

test("a delayed cancel cannot stop a later scan or act on a removed folder", async () => {
  const { model, folder, update } = fixture();
  const stalled: Folder = { ...folder, status: "stalled" };
  const cancel = vi.spyOn(model.host, "cancel");
  update([stalled]);
  update([{ ...stalled, status: "scanning" }]);
  await model.manage("cancel", stalled);
  update([{ ...folder, id: 9 }]);
  await model.manage("cancel", stalled);
  expect(cancel).not.toHaveBeenCalled();
});
