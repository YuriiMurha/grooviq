import { afterEach, expect, test, vi } from "vitest";
import { BrowserModel, limitQuery, nameParts, pageSize, peakHeight, soundName, visibleRange, type BrowserHost, type Folder, type Page, type Sound } from "./browser";

afterEach(() => { vi.useRealTimers(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const folder: Folder = { id: 8, revision: 1, name: "Kit", sounds: 40000, status: "ready" };
  let update!: (folders: Folder[]) => void;
  const searches: { start: number; reply: ReturnType<typeof deferred<Page>> }[] = [];
  const plays: { sound: Sound; ticket: number; reply: ReturnType<typeof deferred<void>> }[] = [];
  const stops: number[] = [];
  const placements: string[] = [];
  const place = deferred<void>();
  const waiting: (Sound | null)[] = [];
  const host: BrowserHost = {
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
  return { folder, update, row, first, model, searches, plays, stops, placements, waiting, place, close };
}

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

test("a folder revision retires pages and playback, then refreshes the waiting reference", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(0);
  f.update([{ ...f.folder, revision: 2 }]);
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.model.row(0)).toBeUndefined();
  expect(f.model.unavailable).toBe(true);
  await Promise.resolve();
  expect(f.model.selected).toEqual({ ...f.row(0), revision: 2 });
  expect(f.waiting.at(-1)).toEqual(f.model.selected);
  f.close();
  f.searches[1].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  expect(f.model.row(0)).toBeUndefined();
});

test("one Enter at a time and an older placement cannot clear a later pick", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(0);
  const placed = f.model.place();
  void f.model.place();
  f.model.move(1);
  f.place.resolve();
  await placed;
  expect(f.placements).toEqual(["0"]);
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
  const placed = f.model.place();
  f.place.reject("online");
  await placed;
  expect(f.model.error).toBeTruthy();
  expect(f.waiting).toEqual([f.row(0)]);
  f.model.listen(f.row(0));
  f.plays[1].reply.reject("gone");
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
  vi.advanceTimersByTime(60);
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
  f.model.host.describe = async () => { throw "gone"; };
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
  details.request(f.row(0));
  for (let first = 1; first < 200; first += 10) {
    const leave = Array.from({ length: 10 }, (_, n) => details.request(f.row(first + n)));
    await vi.advanceTimersByTimeAsync(60);
    leave.forEach(stop => stop());
  }
  expect(details.get(f.row(0))).toBeDefined();
  expect(details.get(f.row(1))).toBeUndefined();
  expect(details.get(f.row(200))).toBeDefined();
});
