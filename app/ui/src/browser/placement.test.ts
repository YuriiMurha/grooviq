import { expect, onTestFinished, test, vi } from "vitest";
import { MAX_SONG_TICKS } from "../playlist/geometry";
import { allowPanelStep, PlacementDrag, placementEscape, settledWaiting, type DropHit } from "./placement";

function fixture() {
  const pointer = { pointerId: 7, x: 10, y: 20 };
  const away = { ...pointer, x: 80 };
  const project = { generation: 1, replacements: 2 };
  const sound = { root: 3, revision: 4, id: "sound-5", name: "Bell", folder: "Studio" };
  const source = { project, sound };
  const pattern = { generation: 1, patternId: 9, revision: 10 };
  const stamp = { generation: 1, revision: 11 };
  const append = { layout: 6, destination: { kind: "append" as const } };
  const hit = { layout: 6, destination: { kind: "hit" as const, pattern, step: 3 } };
  const clip = { layout: 8, destination: { kind: "clip" as const, stamp, track: 12, startTick: 960 } };
  return { drag: new PlacementDrag(pointer, source), pointer, away, source, append, hit, clip };
}

test("a click stays a click below the shared four CSS pixel threshold", () => {
  const { drag, pointer, source, append } = fixture();
  const near = { ...pointer, x: 13.99 };
  drag.move(near, source, append);
  expect(drag.dragging).toBe(false);
  expect(drag.preview).toBeNull();
  expect(drag.release(near, source, append)).toEqual({ kind: "click" });
  expect(drag.release(near, source, append)).toBeNull();
});

test("after crossing the threshold, returning to the origin never auditions", () => {
  const { drag, pointer, source, append } = fixture();
  drag.move({ ...pointer, y: 24 }, source, append);
  expect(drag.preview).toEqual(append.destination);
  drag.move(pointer, source, null);
  expect(drag.dragging).toBe(true);
  expect(drag.preview).toBeNull();
  expect(drag.release(pointer, source, null)).toEqual({ kind: "cancelled" });
});

test("a fast release without a shown destination cannot submit or click", () => {
  const { drag, source, away, hit } = fixture();
  expect(drag.release(away, source, hit)).toEqual({ kind: "cancelled" });
  expect(drag.release(away, source, hit)).toBeNull();
});

test("crossing surfaces replaces the hint and an invalid target never falls through", () => {
  const { drag, source, away, append, hit, clip } = fixture();
  for (const target of [append, hit, clip, null]) {
    drag.move(away, source, target);
    expect(drag.preview).toEqual(target?.destination ?? null);
  }
  expect(drag.release(away, source, append)).toEqual({ kind: "cancelled" });
});

for (const kind of ["append", "hit", "clip"] as const) {
  test(kind + " consumes exactly one release with the source IDs and the displayed destination", () => {
    const f = fixture();
    const { drag, away, source } = f;
    drag.move(away, source, f[kind]);
    const release = drag.release(away, source, structuredClone(f[kind]));
    expect(release).toEqual({
      kind: "place",
      request: { project: source.project, sound: { root: 3, revision: 4, id: "sound-5", name: "Bell" }, destination: f[kind].destination },
    });
    expect(drag.dragging).toBe(false);
    expect(drag.preview).toBeNull();
    drag.move(away, source, f[kind]);
    expect(drag.release(away, source, f[kind])).toBeNull();
  });
}

test("a new layout, a different column or a stale pattern cannot redirect a release", () => {
  const { hit, append } = fixture();
  const { pattern } = hit.destination;
  const changes: DropHit[] = [
    null, append, { ...hit, layout: 7 },
    { ...hit, destination: { ...hit.destination, step: 4 } },
    ...[ { generation: 2 }, { patternId: 7 }].map(patch =>
      ({ ...hit, destination: { ...hit.destination, pattern: { ...pattern, ...patch } } })),
  ];
  for (const target of changes) {
    const { drag, away, source } = fixture();
    drag.move(away, source, hit);
    expect(drag.release(away, source, target)).toEqual({ kind: "moved" });
  }
});

test("track, snap and arrangement changes retire the clip preview", () => {
  const { clip } = fixture();
  for (const patch of [{ track: 13 }, { startTick: 1200 }, { stamp: { generation: 2, revision: 12 } }]) {
    const { drag, away, source } = fixture();
    drag.move(away, source, clip);
    expect(drag.release(away, source, { ...clip, destination: { ...clip.destination, ...patch } })).toEqual({ kind: "moved" });
  }
});

test("invalid cells and positions or another project's targets cannot light up", () => {
  const { drag, source, away, hit, clip } = fixture();
  const invalid: DropHit[] = [
    ...[-1, 0.5, 256, NaN].map(step => ({ ...hit, destination: { ...hit.destination, step } })),
    ...[-1, MAX_SONG_TICKS, Infinity].map(startTick => ({ ...clip, destination: { ...clip.destination, startTick } })),
    { ...hit, destination: { ...hit.destination, pattern: { ...hit.destination.pattern, generation: 2 } } },
    { ...clip, destination: { ...clip.destination, stamp: { ...clip.destination.stamp, generation: 2 } } },
  ];
  for (const target of invalid) {
    drag.move(away, source, target);
    expect(drag.preview).toBeNull();
  }
});

test("mutating the original stamp, source or shared hit after preview cannot rebind the edit", () => {
  for (const change of ["generation", "replacements", "id", "revision", "root", "step", "pattern"] as const) {
    const { drag, away, source, hit } = fixture();
    drag.move(away, source, hit);
    if (change === "id") source.sound.id = "different";
    else if (change === "revision" || change === "root") source.sound[change]++;
    else if (change === "step") hit.destination.step++;
    else if (change === "pattern") hit.destination.pattern.revision++;
    else source.project[change]++;
    expect(drag.release(away, source, hit)?.kind).toBe(change === "pattern" ? "place" : change === "step" ? "moved" : "cancelled");
  }
});

test("a second pointer neither steals nor cancels a placement", () => {
  const { drag, away, source, hit, clip } = fixture();
  const other = { ...away, pointerId: 8 };
  drag.move(away, source, hit);
  drag.move(other, source, clip);
  drag.cancel(other.pointerId);
  expect(drag.release(other, source, clip)).toBeNull();
  expect(drag.preview).toEqual(hit.destination);
  expect(drag.release(away, source, hit)?.kind).toBe("place");
});

test("lost capture, Escape or an interrupted project cannot revive on release", () => {
  for (const interrupt of ["pointer", "escape", "blocked", "invalid"]) {
    const { drag, away, source, hit } = fixture();
    drag.move(away, source, hit);
    if (interrupt === "pointer") drag.cancel(away.pointerId);
    if (interrupt === "escape") drag.cancel();
    if (interrupt === "blocked") drag.move(away, null, hit);
    if (interrupt === "invalid") drag.move({ ...away, x: NaN }, source, hit);
    expect(drag.preview).toBeNull();
    drag.move(away, source, hit);
    expect(drag.release(away, source, hit)).toBeNull();
  }
});

test("Escape silences and dismisses just the top layer, preserving a playing pick", () => {
  const state = { preview: true, drag: true, menu: true, find: true, overlay: true, placement: true, row: true, waiting: true };
  for (const layer of ["drag", "menu", "find", "overlay", "placement", "row"] as const) {
    expect(placementEscape(state)).toEqual({ stopPreview: true, dismiss: layer });
    state[layer] = false;
  }
  expect(placementEscape(state)).toEqual({ stopPreview: true, dismiss: undefined });
  state.preview = false;
  expect(placementEscape(state)).toEqual({ stopPreview: false, dismiss: "waiting" });
  state.waiting = false;
  expect(placementEscape(state)).toEqual({ stopPreview: false, dismiss: undefined });
});

test("a layout change alone cancels any destination even at the same pointer coordinates", () => {
  for (const kind of ["append", "hit", "clip"] as const) {
    const f = fixture();
    f.drag.move(f.away, f.source, f[kind]);
    const changed = { ...f[kind], layout: f[kind].layout + 1 };
    expect(f.drag.release(f.away, f.source, changed)).toEqual({ kind: "moved" });
    expect(f.drag.release(f.away, f.source, f[kind])).toBeNull();
  }
});

test("bad geometry cannot produce a click or preview", () => {
  const { drag, pointer, source, away, append } = fixture();
  expect(() => new PlacementDrag({ ...pointer, x: NaN }, source)).toThrow(RangeError);
  drag.move(away, source, { ...append, layout: Infinity });
  expect(drag.preview).toBeNull();
  expect(drag.release(away, source, append)).toEqual({ kind: "cancelled" });
});

test("only the settled choice reaches the rack and a clear revokes pending work", () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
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

test("recording or a fader update leaves a drop on the same step or clip target valid", () => {
  for (const kind of ["hit", "clip"] as const) {
    const f = fixture();
    f.drag.move(f.away, f.source, f[kind]);
    const current = structuredClone(f[kind]);
    if (current.destination.kind === "hit") current.destination.pattern = { ...current.destination.pattern, revision: 42 };
    else current.destination.stamp = { ...current.destination.stamp, revision: 77 };
    expect(f.drag.release(f.away, f.source, current)?.kind).toBe("place");
  }
});

test("only the active drag owns Enter and Space on a focused waiting step", () => {
  const { drag, source, away, hit } = fixture();
  expect(drag.blocksWaitingKey("Enter")).toBe(false);
  drag.move(away, source, hit);
  expect(drag.blocksWaitingKey("Enter")).toBe(true);
  expect(drag.blocksWaitingKey(" ")).toBe(true);
  expect(drag.blocksWaitingKey("Escape")).toBe(false);
  drag.move(away, source, null);
  expect(drag.blocksWaitingKey(" ")).toBe(true);
  drag.move(away, source, hit);
  expect(drag.release(away, source, hit)?.kind).toBe("place");
  expect(drag.blocksWaitingKey(" ")).toBe(false);
  expect(drag.release(away, source, hit)).toBeNull();
});

test("only a changed revision of the dragged folder retires the drop, once", () => {
  const { drag, source, away, clip } = fixture();
  const { sound } = source;
  drag.move(away, source, clip);
  expect(drag.cancelRescan(sound.root + 1, sound.revision + 1)).toBe(false);
  expect(drag.cancelRescan(sound.root, sound.revision)).toBe(false);
  expect(drag.cancelRescan(sound.root, sound.revision + 1)).toBe(true);
  expect(drag.cancelRescan(sound.root, sound.revision + 1)).toBe(false);
  expect(drag.preview).toBeNull();
  expect(drag.release(away, source, clip)).toBeNull();
});

test("releasing an outlined sampler cannot append or retarget after replacement", () => {
  const swap = { layout: 6, destination: { kind: "swap" as const, channel: 8, sampleRevision: "1:8:12", name: "Kick" } };
  for (const hit of [null, fixture().append, { ...swap, layout: 7 },
    { ...swap, destination: { ...swap.destination, channel: 9 } },
    { ...swap, destination: { ...swap.destination, sampleRevision: "1:8:13" } }]) {
    const { drag, source, away } = fixture();
    drag.move(away, source, swap);
    expect(drag.release(away, source, hit)).toEqual({ kind: "moved" });
  }
  const { drag, source, away } = fixture();
  drag.move(away, source, swap);
  expect(drag.release(away, source, swap)).toMatchObject({ kind: "place", request: { destination: swap.destination } });
});

test("an outside press can only finish on the same waiting or newly added step", () => {
  const waiting = { owner: "bell", step: 4 };
  const cell = { owner: "7:1:3", step: 8, channel: 9 };
  expect(allowPanelStep(waiting, { ...waiting })).toBe(true);
  expect(allowPanelStep(waiting, { ...waiting, owner: "rim" })).toBe(false);
  expect(allowPanelStep(waiting, { ...waiting, step: 5 })).toBe(false);
  expect(allowPanelStep(waiting, null)).toBe(false);
  expect(allowPanelStep(null, waiting)).toBe(false);
  expect(allowPanelStep(cell, cell, 9)).toBe(true);
  expect(allowPanelStep(cell, cell)).toBe(false);
  expect(allowPanelStep(cell, cell, 8)).toBe(false);
  expect(allowPanelStep(cell, { ...cell, channel: 8 }, 8)).toBe(false);
  expect(allowPanelStep(cell, { ...cell, owner: "7:2:3" }, 9)).toBe(false);
});
