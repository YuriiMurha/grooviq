import { describe, expect, it } from "vitest";
import type { ArrangementPage, ClipSummary } from "../api/arrangement";
import { visibleWaveforms } from "./audio/waveforms";
import { ClipGroupGesture, marqueeRect, marqueeSelection } from "./groupGesture";
import { extent, hitClip, projectClips, viewport } from "./viewport";
import { visibleClipLabels } from "./visibleClipLabels";

const CLIPS = 10_000;
const TRACKS = 128;
const BAR_TICKS = 3840;
const COLUMN_TICKS = 960;
const LABEL_LIMIT = 1024;
const trackId = (row: number) => 20_001 + row * 2;
const clipId = (column: number, row: number) => 1 + column * TRACKS + row;
const kindAt = (column: number, row: number) => ["audio", "pattern", "automation", "pattern"][(column + row) % 4];

function densePage(): ArrangementPage {
  const clips = Array.from({ length: CLIPS }, (_, index): ClipSummary => {
    const column = Math.floor(index / TRACKS), row = index % TRACKS;
    const kind = kindAt(column, row);
    const content: ClipSummary["content"] = kind === "audio"
      ? { type: "audio", asset: 30_001, sourceStart: 0, sourceEnd: 12_000, gain: 1, reverse: false, fadeIn: 0, fadeOut: 0 }
      : kind === "automation"
        ? { type: "automation", target: { type: "channelPan", channel: 1 }, priority: 40_000 + index, pointCount: 2, offsetTick: 0, lengthTicks: 480 }
        : { type: "pattern", pattern: 30_002, offsetTick: 0, lengthTicks: 480 };
    return { id: index + 1, track: trackId(row), name: `Clip ${index + 1}`, startTick: 240 + column * COLUMN_TICKS, muted: false, content };
  });
  return {
    generation: 7, revision: 2, offset: 0, total: clips.length, clips,
    tracks: Array.from({ length: TRACKS }, (_, row) => ({ id: trackId(row), name: `Track ${row + 1}`, color: row % 6, mute: false })),
    audioAssets: [{ id: 30_001, sourceRate: 48_000, sourceFrames: 48_000, sample: { path: "generated.wav", file: null }, originalTempo: null, originalKey: null, missing: false }],
    loopRegion: null, playMode: "song", songError: null, pendingRequests: [], warnings: [],
  };
}

function grid(column: number, row: number, columns: number, rows: number) {
  return Array.from({ length: columns * rows }, (_, index) => {
    const atColumn = column + Math.floor(index / rows), atRow = row + index % rows;
    return { column: atColumn, row: atRow, id: clipId(atColumn, atRow) };
  });
}

// Count actual indexed reads, including the reads made inside native map/filter/iteration.
// Keep the proxies test-local and check outputs outside the measured interval.
function entryWork() {
  let visits = 0;
  return {
    observe<T>(entries: readonly T[]): readonly T[] {
      return new Proxy(entries, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^(0|[1-9]\d*)$/.test(key)) visits++;
          return Reflect.get(target, key, receiver);
        },
      });
    },
    observeMembership<T>(entries: ReadonlySet<T>): ReadonlySet<T> {
      return new Proxy(entries, {
        get(target, key) {
          const member: unknown = Reflect.get(target, key, target);
          if (typeof member !== "function") return member;
          return (...args: unknown[]) => {
            // A lookup is constant work; starting a traversal is charged by its input size.
            visits += key === "has" ? 1 : target.size;
            return Reflect.apply(member, target, args);
          };
        },
      });
    },
    check<T>(label: string, budget: number, run: () => T): T {
      const before = visits;
      const result = run();
      const reads = visits - before;
      if (budget > 0) expect(reads, label).toBeGreaterThan(0);
      expect(reads, label).toBeLessThanOrEqual(budget);
      return result;
    },
  };
}

const noPreview = { preview: null, previewIndex: -1, groupPreview: null, previewMembers: new Set<number>() };

describe("dense playlist work budgets", () => {
  it("projects the full arrangement and derives its extent with one pass per input", () => {
    const page = densePage(), work = entryWork();
    const projectionBudget = page.clips.length + page.tracks.length + page.audioAssets.length;
    const { clips: projected, lanes } = work.check("projection entries", projectionBudget, () => projectClips({
      ...page, clips: work.observe(page.clips), tracks: work.observe(page.tracks), audioAssets: work.observe(page.audioAssets),
    }, 120));
    expect(lanes).toHaveLength(TRACKS);
    for (let i = 0; i < projected.length; i++) {
      if (lanes[i % TRACKS][Math.floor(i / TRACKS)] !== projected[i]) throw new Error(`Wrong lane or paint order at clip ${i}`);
    }
    expect(projected.map(({ id, kind, trackIndex, lengthTicks }) => ({ id, kind, trackIndex, lengthTicks }))).toEqual(
      page.clips.map((clip, index) => ({ id: clip.id, kind: clip.content.type, trackIndex: index % TRACKS, lengthTicks: 480 })),
    );
    const view = viewport(768, 384, 0, 0, 192, BAR_TICKS);
    const extentBudget = projected.length;
    expect(work.check("extent entries", extentBudget, () => extent(work.observe(projected), page.tracks.length, view, BAR_TICKS)))
      .toEqual({ width: 6852, height: 8256 });
  });

  it.each([
    { camera: "initial", column: 0, row: 0, zoom: 192, columns: 16, bins: 24 },
    { camera: "scrolled", column: 12, row: 8, zoom: 192, columns: 16, bins: 24 },
    { camera: "zoomed", column: 12, row: 8, zoom: 384, columns: 8, bins: 47 },
  ])("bounds labels, picking, marquee and waveform preparation in the $camera viewport", ({ column, row, zoom, columns, bins }) => {
    const page = densePage(), work = entryWork();
    const clips = work.observe(projectClips(page, 120).clips);
    const view = viewport(768, 384, column * zoom / 4, row * 64, zoom, BAR_TICKS);
    const visible = grid(column, row, columns, 6);
    const visibleIds = visible.map(({ id }) => id);
    const clipScanBudget = clips.length;

    const labels = work.check("label entries", clipScanBudget, () => visibleClipLabels({ ...noPreview, clips, view }));
    expect(labels.map(clip => clip.id)).toEqual(visibleIds);

    const hit = work.check("hit candidates", clipScanBudget, () => hitClip(clips, zoom / 8, 32, view));
    expect(hit?.clip.id).toBe(visibleIds[0]);
    expect(hit?.edge).toBeNull();
    expect(work.check("miss candidates", clipScanBudget, () => hitClip(clips, 0, 8, view))).toBeNull();

    const occupied = work.check("draw candidates", clipScanBudget, () => hitClip(clips, 0, 8, view, hit?.clip));
    expect(occupied?.snappedOnly).toBe(true);
    expect(occupied?.clip.id).toBe(visibleIds[0]);

    const rect = marqueeRect({ x: 768, y: 384 }, { x: 0, y: 0 });
    expect(work.check("marquee candidates", clipScanBudget, () => marqueeSelection(clips, rect, view))).toEqual(visibleIds);

    const observedPage = { ...page, clips: work.observe(page.clips), audioAssets: work.observe(page.audioAssets) };
    const waveformBudget = clips.length + page.clips.length + page.audioAssets.length;
    const waveforms = work.check("waveform clip, source and asset entries", waveformBudget,
      () => visibleWaveforms(observedPage, clips, view, new Set()));
    const audio = visible.filter(({ column, row }) => kindAt(column, row) === "audio");
    expect(waveforms.map(({ clip, key }) => ({ id: clip.id, key }))).toEqual(audio.map(({ id }) => ({
      id, key: { generation: page.generation, asset: 30_001, start: 0, end: 12_000, bins },
    })));
  });

  it("stops visiting candidates once the label limit is reached", () => {
    const work = entryWork();
    const clips = work.observe(projectClips(densePage(), 120).clips);
    const view = viewport(80 * 48, TRACKS * 64, 0, 0, 192, BAR_TICKS);
    const labels = work.check("fully visible label entries", LABEL_LIMIT, () => visibleClipLabels({ ...noPreview, clips, view }));
    expect(labels.map(clip => clip.id)).toEqual(Array.from({ length: LABEL_LIMIT }, (_, index) => index + 1));
  });

  it("captures and releases a thousand members once while pointer updates read no members", () => {
    const page = densePage(), work = entryWork();
    const { clips } = projectClips(page, 120);
    const selectionView = viewport(25 * 48, 40 * 64, 3 * 48, 8 * 64, 192, BAR_TICKS);
    const selectedIds = work.check("large marquee candidates", clips.length, () => marqueeSelection(work.observe(clips),
      marqueeRect({ x: 0, y: 0 }, { x: selectionView.width, y: selectionView.height }), selectionView));
    const selected = grid(3, 8, 25, 40);
    expect(selectedIds).toHaveLength(1_000);
    expect(selectedIds).toEqual(selected.map(({ id }) => id));

    const guard = { pointerId: 2, stamp: { generation: page.generation, revision: page.revision }, replacements: 3 };
    const originTick = 3360, originTrack = 8, quantum = 60;
    const members = selectedIds.map(id => clips[id - 1]);
    const captureBudget = members.length + page.tracks.length;
    const gesture = work.check("group capture entries", captureBudget, () => new ClipGroupGesture({
      ...guard, kind: "move", originTick, originTrack, quantum, tracks: work.observe(page.tracks),
    }, work.observe(members)));
    expect([...gesture.memberIds]).toEqual(selectedIds);

    // Capture copies the arrays. Observe the owned arrays too, so a later scan of that
    // copy counts whether it uses a native method or an explicitly indexed loop.
    const wrapped: string[] = [];
    for (const key of Object.keys(gesture)) {
      const value: unknown = Reflect.get(gesture, key);
      if (!Array.isArray(value)) continue;
      const observed = work.observe(value);
      expect(Reflect.set(gesture, key, observed)).toBe(true);
      expect(Reflect.get(gesture, key)).toBe(observed);
      wrapped.push(key);
    }
    expect(wrapped.sort()).toEqual(["clips", "tracks"]);
    const membership = work.observeMembership(gesture.memberIds);
    expect(Reflect.set(gesture, "memberIds", membership)).toBe(true);
    expect(gesture.memberIds).toBe(membership);
    const pointerEntryBudget = 0; // Updates should only use the captured scalar bounds.
    for (let step = 1; step <= 64; step++) {
      const deltaTicks = step * quantum, deltaTracks = step % 5;
      work.check("group pointer update entries", pointerEntryBudget, () => gesture.update(originTick + deltaTicks, originTrack + deltaTracks));
      expect(gesture.preview).toEqual({ kind: "move", deltaTicks, deltaTracks });
    }

    work.check("group pointer update entries", pointerEntryBudget, () => gesture.update(originTick + COLUMN_TICKS, originTrack + 1));
    const dragView = viewport(768, 384, 12 * 48, 8 * 64, 192, BAR_TICKS);
    const dragLabelBudget = 2 * clips.length; // At most one visit and one membership lookup per clip.
    const labels = work.check("drag label candidates and membership", dragLabelBudget, () => visibleClipLabels({
      ...noPreview, clips: work.observe(clips), view: dragView, groupPreview: gesture.preview,
      previewMembers: membership,
    }));
    expect(labels.map(({ id, startTick, trackIndex }) => ({ id, startTick, trackIndex }))).toEqual(
      grid(11, 8, 16, 5).map(({ id, column, row }) => ({ id, startTick: 240 + (column + 1) * COLUMN_TICKS, trackIndex: row + 1 })),
    );

    work.check("group release pointer update entries", pointerEntryBudget, () => gesture.update(0, TRACKS - 1));
    expect(gesture.preview).toEqual({ kind: "move", deltaTicks: -3120, deltaTracks: 80 });
    const releaseBudget = 2 * members.length; // One captured member and destination track per operation.
    const batch = work.check("group release entries", releaseBudget, () => gesture.take(guard));
    expect(batch).toEqual(selected.map(({ id, column, row }) => ({
      kind: "move", clip: id, track: trackId(row + 80), startTick: (column - 3) * COLUMN_TICKS,
    })));
    expect(gesture.take(guard)).toBeNull();
  });
});
