import { invoke } from "@tauri-apps/api/core";
import { expect, test, vi } from "vitest";
import type { ArrangementPage } from "../api/arrangement";
import { exportLoops, readExportTarget, sameTarget, songExtent, type ExportTarget } from "./exportTarget";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const signature = { beats: 4, unit: 4 };
const pattern = { generation: 1, mode: "pattern", id: 2, name: "Break" } satisfies ExportTarget;
const song = { generation: 1, mode: "song", revision: 3, bpm: 120, extent: { ticks: 3840, bars: 1, seconds: 2 } } satisfies ExportTarget;
const row = { id: 7, name: "Verse", muted: false, track: 1, startTick: 0 };
const clip = { ...row, content: { type: "pattern" as const, pattern: 2, offsetTick: 0, lengthTicks: 3840 } };

test("song length includes leading silence, muted clips and partial bars in the project signature", () => {
  const scene = { clips: [clip, { ...clip, id: 8, startTick: 3840, muted: true }], audioAssets: [] };
  expect(songExtent(scene, 120, signature)).toEqual({ ticks: 7680, bars: 2, seconds: 4 });
  expect(songExtent(scene, 60, { beats: 7, unit: 8 })).toEqual({ ticks: 7680, bars: 3, seconds: 8 });
  expect(songExtent({ clips: [], audioAssets: [] }, 120, signature)).toEqual({ ticks: 0, bars: 0, seconds: 0 });
});

test("trimmed audio uses the source sample rate and the same tick rounding as the Playlist", () => {
  const scene: Pick<ArrangementPage, "clips" | "audioAssets"> = {
    clips: [{ ...row, startTick: 3840, content: { type: "audio", asset: 5, sourceStart: 22050,
      sourceEnd: 66151, reverse: true, fadeIn: 100, fadeOut: 0, gain: 1 } }],
    audioAssets: [{ id: 5, sourceRate: 44100, sourceFrames: 70000, missing: true, originalTempo: null,
      originalKey: null, sample: { path: "beat.wav", file: null } }],
  };
  expect(songExtent(scene, 120, signature).ticks).toBe(5761);
  expect(() => songExtent({ ...scene, audioAssets: [] }, 120, signature)).toThrow();
});

test("a stale source or different playback mode requires another decision", () => {
  expect(sameTarget(pattern, { ...pattern })).toBe(true);
  expect(sameTarget(pattern, { ...pattern, id: 4 })).toBe(false);
  expect(sameTarget(pattern, { ...pattern, name: "Chorus" })).toBe(false);
  expect(sameTarget(pattern, song)).toBe(false);
  expect(sameTarget(song, { ...song, generation: 2 })).toBe(false);
  expect(sameTarget(song, { ...song, revision: 4 })).toBe(false);
  expect(sameTarget(song, { ...song, bpm: 130 })).toBe(false);
  expect(sameTarget(song, { ...song, extent: { ...song.extent, bars: 2 } })).toBe(false);
  expect(sameTarget(song, { ...song, extent: { ...song.extent, ticks: 3839 } })).toBe(false);
});

// Put the last bar on page two so reusing a stale length or fetching it again is observable.
function songReplies(generation: number, bpm: number, revision = song.revision) {
  const first: ArrangementPage = {
    generation, revision, offset: 0, total: 257,
    tracks: [{ id: row.track, name: "Beat", color: 0, mute: false }],
    clips: Array.from({ length: 256 }, (_, id) => ({ ...clip, id, startTick: id * 3840 })),
    audioAssets: [], loopRegion: null, playMode: "song", songError: null, pendingRequests: [], warnings: [],
  };
  const finalBar = generation === song.generation && revision === song.revision ? 256 : 257;
  const last = { ...clip, id: 256, startTick: finalBar * 3840 };
  const view = { generation, bpm, timeSignature: signature, pattern };
  const pages: number[] = [];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "pattern_list") return { generation, view, arrangementRevision: first.revision, selected: pattern.id };
    if (command !== "arrangement_view" || !args || !("offset" in args)) throw new Error("Unexpected request");
    const offset = Number(args.offset);
    pages.push(offset);
    return offset === 0 ? first : { ...first, offset, clips: [last] };
  });
  return pages;
}

const previous = { ...song, extent: { ticks: 257 * 3840, bars: 257, seconds: 514 } };

test("a matching song only checks the first page when the file prompt returns", async () => {
  const pages = songReplies(1, 120);
  expect(await readExportTarget(() => true, previous)).toEqual(previous);
  expect(pages).toEqual([0]);
});

test("tempo changes at the same revision invalidate the cached length", async () => {
  const pages = songReplies(1, 60);
  expect(await readExportTarget(() => true, previous)).toMatchObject({ bpm: 60, extent: { seconds: 1028 } });
  expect(pages).toEqual([0, 256]);
});

test("another generation can have a different ending at the same revision and tempo", async () => {
  const pages = songReplies(2, 120);
  expect(await readExportTarget(() => true, previous)).toMatchObject({ generation: 2, extent: { bars: 258, seconds: 516 } });
  expect(pages).toEqual([0, 256]);
});

test("an arrangement edit at the same tempo invalidates the last page", async () => {
  const pages = songReplies(1, 120, 4);
  expect(await readExportTarget(() => true, previous)).toMatchObject({ revision: 4, extent: { bars: 258, seconds: 516 } });
  expect(pages).toEqual([0, 256]);
});

test("only pattern exports take the requested repeats", () => {
  expect(exportLoops(song, "8")).toBe(1);
  expect(exportLoops(pattern, "8")).toBe(8);
  expect(exportLoops(pattern, "999")).toBe(16);
  expect(exportLoops(pattern, "")).toBe(1);
});
