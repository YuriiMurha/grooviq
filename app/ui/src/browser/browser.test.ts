import { expect, test } from "vitest";
import { BrowserModel, nameParts, pageSize, soundName, visibleRange, type BrowserHost, type Folder, type Page, type Sound } from "./browser";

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
  const host: BrowserHost = {
    watch(next) { update = next; update([folder]); return () => {}; },
    choose: async () => {}, refresh: async () => {}, cancel: async () => {}, remove: async () => {},
    search(query) {
      const reply = deferred<Page>();
      searches.push({ start: query.start, reply });
      return reply.promise;
    },
    describe: async () => "online",
    preview(sound, ticket) {
      const reply = deferred<void>();
      plays.push({ sound: { ...sound, name: "Kick", folder: "Pack" }, ticket, reply });
      return reply.promise;
    },
    stop(ticket) { stops.push(ticket); },
    waiting() {},
    place(sound) { placements.push(sound.id); return place.promise; },
  };
  const row = (n: number): Sound => ({ id: String(n), name: "Kick", folder: "Pack", root: folder.id, revision: 1 });
  const first = Array.from({ length: pageSize }, (_, i) => row(i));
  const model = new BrowserModel(host);
  const close = model.connect();
  return { folder, update, row, first, model, searches, plays, stops, placements, place, close };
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

test("a folder revision retires the cache, selection and pending audition", async () => {
  const f = fixture();
  f.searches[0].reply.resolve({ hits: f.first, next: 128 });
  await Promise.resolve();
  f.model.move(0);
  f.update([{ ...f.folder, revision: 2 }]);
  expect(f.stops).toEqual([f.plays[0].ticket]);
  expect(f.model.row(0)).toBeUndefined();
  expect(f.model.selected).toBeUndefined();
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
