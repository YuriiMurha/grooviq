import { describe, expect, it } from "vitest";
import {
  blockState, gridPlan, hitStarts, predictRecut, previewShape, reduceBlocks, shapeMove, sliceForKey, sliceNumber, sliceUndo, tighten,
  type BlockGesture, type BlockSound, type BlockState,
} from "./blocks";

// Key order differs from time order after a recut. The IDs need not fit in a JS number.
const first = "9007199254740992";
const second = "9007199254740993";
const last = "19";
const sound: BlockSound = {
  stamp: "7:1:4:5",
  rate: 48_000,
  bpm: 120,
  frames: 48_000,
  trim: { start: 200, end: 42_000 },
  playback: { mode: "one", id: second },
  slices: [
    { id: first, key: 60, start: 0, trigger: 0, cents: -100, gain: 0.1, fadeOut: 200, reverse: false, muted: true },
    { id: second, key: 65, start: 10_000, trigger: 12_500, cents: 1150, gain: 0.7, fadeOut: 0, reverse: true, muted: false },
    { id: last, key: 62, start: 30_000, trigger: 31_000, cents: 0, gain: 1, fadeOut: 17_950, reverse: false, muted: false },
  ],
};

const initial = () => blockState(sound);
const next = (state: BlockState, gesture: BlockGesture) => reduceBlocks(state, gesture).state;
const select = (id: string) => next(initial(), { type: "select", id });
const all = () => next(select(first), { type: "all", enabled: true });
const key = (state: BlockState, key: string, focus: "slice" | "flag" = "slice", options = {}) =>
  reduceBlocks(state, { type: "key", focus, key, ...options });

function settings(state: BlockState, gesture: BlockGesture) {
  const { commands } = reduceBlocks(state, gesture);
  expect(commands).toHaveLength(1);
  const change = commands[0].change;
  if (change.type !== "settings") throw Error("expected slice settings");
  return change.values;
}

describe("Blocks selection and gestures", () => {
  it("a refresh of the same sound keeps the chosen slice and a held drag", () => {
    const down = next(select(last), { type: "begin", field: "trigger", pointer: 7 });
    const held = next(down, { type: "move", pointer: 7, delta: 300 });
    const synced = next(held, { type: "sync", sound: { ...sound } });
    expect(synced.selected).toBe(last);
    expect(synced.drag).toBe(held.drag);
    expect(reduceBlocks(synced, { type: "end", pointer: 7 }).commands[0].change)
      .toEqual({ type: "triggers", frames: [0, 12500, 31300] });
  });

  it("drag_emits_one_commit_and_escape_none", () => {
    const start = next(select(first), { type: "begin", pointer: 7, field: "cents" });
    const moved = reduceBlocks(start, { type: "move", pointer: 7, delta: 300 });
    expect(moved.commands).toEqual([]);
    const final = next(moved.state, { type: "move", pointer: 7, delta: -200 });
    const completed = reduceBlocks(final, { type: "end", pointer: 7 });
    const cancelled = key(final, "Escape");
    expect([completed.commands.length, cancelled.commands.length]).toEqual([1, 0]);
    expect(completed.commands[0].stamp).toBe(sound.stamp);
    expect(completed.commands[0].change).toMatchObject({ type: "settings", values: [{ id: first, cents: -300 }] });
    expect(completed.commands[0].change).toEqual(final.drag?.preview);
    expect(cancelled.state.drag).toBeNull();
    expect(reduceBlocks(cancelled.state, { type: "end", pointer: 7 }).commands).toEqual([]);
    expect(reduceBlocks(completed.state, { type: "end", pointer: 7 }).commands).toEqual([]);
    expect(sound.slices[0].cents).toBe(-100);
  });

  it("rejects foreign pointers, old releases after a refresh, and drags back to zero", () => {
    const start = next(all(), { type: "begin", pointer: 5, field: "gain" });
    const moved = next(start, { type: "move", pointer: 5, delta: -0.5 });
    expect(next(moved, { type: "move", pointer: 7, delta: 0 })).toBe(moved);
    expect(next(moved, { type: "end", pointer: 7 })).toBe(moved);
    const restored = next(moved, { type: "move", pointer: 5, delta: 0 });
    const changed = next(moved, { type: "sync", sound: { ...sound, stamp: "new" } });
    for (const state of [restored, changed]) {
      expect(reduceBlocks(state, { type: "end", pointer: 5 }).commands).toEqual([]);
    }
  });

  it("selects by time, numbers by key and assigns One only on request", () => {
    const step = key(select(second), "ArrowRight");
    expect(step.state.selected).toBe(last);
    expect(step.commands).toEqual([]);
    expect(step.state.sound.playback).toEqual({ mode: "one", id: second });
    expect(sound.slices.map(sliceNumber)).toEqual([1, 6, 3]);
    expect(key(step.state, "ArrowRight").state.selected).toBe(last);
    expect(key(step.state, "ArrowLeft").state.selected).toBe(second);
    expect(reduceBlocks(step.state, { type: "playback", mode: "one" }).commands[0].change)
      .toEqual({ type: "playback", playback: { mode: "one", id: last } });
    expect(reduceBlocks(select(second), { type: "playback", mode: "one" }).commands).toEqual([]);
    expect(next(step.state, { type: "select", id: "gone" })).toBe(step.state);
  });

  it("addresses the stored One assignment or the mapped key even after selecting another block", () => {
    const { sound: current } = select(last);
    expect(sliceForKey(current, 60)?.id).toBe(second);
    expect(sliceForKey(current, 62)?.id).toBe(second);
    const mapped = { ...current, playback: { mode: "slices" } } as const;
    expect(sliceForKey(mapped, 61)).toBeUndefined();
    expect(sliceForKey(mapped, 62)?.id).toBe(last);
    expect(sliceForKey(mapped, 65)?.id).toBe(second);
    expect(sliceForKey({ ...current, playback: { mode: "whole" } }, 60)).toBeUndefined();
  });

  it("submits a recut and a surviving One assignment as a single change", () => {
    for (const replacement of [undefined, second, "gone"]) {
      expect(reduceBlocks(select(second), { type: "join", replacement })).toMatchObject({
        blocked: "one", commands: [], assignment: { starts: [0, 30_000], choices: [{ id: first }, { id: last }] },
      });
    }
    expect(reduceBlocks(initial(), { type: "grid", division: 4 }).assignment?.choices.map(s => s.id)).toEqual([first]);
    const assigned = blockState({ ...sound, playback: { mode: "one", id: last } });
    expect(reduceBlocks(assigned, { type: "join" }).assignment?.preferred).toBe(second);
    const accepted = reduceBlocks(select(second), { type: "join", replacement: last });
    expect(accepted.commands).toEqual([{
      stamp: sound.stamp,
      change: { type: "recut", starts: [0, 30_000], playback: { mode: "one", id: last } },
    }]);
    expect(accepted.state.sound.playback).toEqual({ mode: "one", id: second });
  });

  it("only offers Undo for the exact acknowledged action on this channel", () => {
    const head = { channel: 4, token: "7:8:9", pattern: null, value: null, label: "edit" };
    expect(sliceUndo(head, 4, head.token)).toBe(head);
    expect(sliceUndo(head, 4, "7:8:8")).toBeNull();
    expect(sliceUndo(head, 5, head.token)).toBeNull();
    expect(sliceUndo(null, 4, head.token)).toBeNull();
  });
});

describe("Slice settings", () => {
  it("uses the current precision for just the distance since the last move", () => {
    const start = { y: 200, scale: 10, delta: 0 };
    expect(shapeMove(start, 197, false, false)).toBe(start);
    const coarse = shapeMove(start, 169, false, false);
    expect(coarse.delta).toBe(300);
    const fine = shapeMove(coarse, 159, true, false);
    expect(fine.delta).toBe(310);
    expect(shapeMove(fine, 149, false, false).delta).toBe(410);
    expect(shapeMove(fine, 160, true, false).delta).toBe(309);
    const level = shapeMove({ ...start, scale: 0.01 }, 188, false, true);
    expect(shapeMove(level, 190, true, true).delta).toBe(0.1);
  });
  it("previews the same bounded settings as the queued gesture and preserves the accepted map", () => {
    const preview = previewShape(sound, second, true, { type: "adjust", field: "cents", delta: 300 });
    expect(preview.slices.map(s => s.cents)).toEqual([-50, 1200, 50]);
    expect(sound.slices.map(s => s.cents)).toEqual([-100, 1150, 0]);
    expect(preview.slices.map(s => [s.start, s.trigger])).toEqual(sound.slices.map(s => [s.start, s.trigger]));
    expect(previewShape(sound, "gone", false, { type: "adjust", field: "gain", delta: 0.4 })).toBe(sound);
  });
  it("moves All by one shared delta up to the first limit for each field", () => {
    const pitch = settings(all(), { type: "adjust", field: "cents", delta: 200 });
    expect(pitch.map(s => s.cents)).toEqual([-50, 1200, 50]);
    expect(pitch.map(s => s.id)).toEqual([first, second, last]);
    const fades = settings(all(), { type: "adjust", field: "fadeOut", delta: 2000 });
    expect(fades.map(s => s.fadeOut)).toEqual([250, 50, 18_000]);
    const off = settings(all(), { type: "adjust", field: "gain", delta: -5 });
    expect(off.map(s => s.gain)).toEqual([0, Math.fround(0.6), Math.fround(0.9)]);
    const loud = settings(all(), { type: "adjust", field: "gain", delta: 3 });
    expect(loud[2].gain).toBeCloseTo(10 ** (6 / 20), 6);
    expect(loud[2].gain - loud[0].gain).toBeCloseTo(0.9);
    expect(reduceBlocks(all(), { type: "adjust", field: "fadeOut", delta: -10 }).commands).toEqual([]);
  });

  it("moves cents by semitones or tenths and leaves note keys and transport alone", () => {
    const state = select(first);
    expect(key(state, "ArrowUp").commands[0].change).toMatchObject({ values: [{ id: first, cents: 0 }] });
    expect(key(state, "ArrowDown", "slice", { shiftKey: true }).commands[0].change)
      .toMatchObject({ values: [{ id: first, cents: -110 }] });
    expect(key(state, "ArrowUp", "slice", { ctrlKey: true }).handled).toBe(false);
    for (const k of ["r", "m", "R", "M", " "]) expect(key(state, k).handled).toBe(false);
    expect(key(all(), "®", "slice", { code: "KeyR", altKey: true }).commands[0].change)
      .toMatchObject({ values: [{ reverse: true }, { reverse: true }, { reverse: true }] });
    expect(key(all(), "m", "slice", { altKey: true }).commands[0].change)
      .toMatchObject({ values: [{ muted: false }, { muted: false }, { muted: false }] });
    expect(key(state, "r", "slice", { altKey: true, repeat: true }).commands).toEqual([]);
  });
});

describe("Chop timing", () => {
  it("Tighten keeps endpoints, resolves collisions by distance then time, and reports skipped IDs", () => {
    const map = (positions: number[]) => ({ ...sound, frames: 24000, playback: { mode: "slices" as const }, slices: positions.map((trigger, i) =>
      ({ ...sound.slices[0], id: String(100 + i), start: i * 3000, trigger })) });
    const input = map([0, 5300, 6500, 17000, 20000, 23999]);
    const { frames, skipped } = tighten(input);
    expect(frames).toEqual([0, 5300, 6000, 18000, 20000, 23999]);
    expect(skipped).toEqual(["101", "104", "105"]);
    expect(tighten(map([0, 5800, 6200])).frames).toEqual([0, 6000, 6200]);
    expect(tighten(map([0, 2900, 6100]))).toEqual({ frames: [0, 2900, 6000], skipped: ["101"], changed: [6000] });
    expect(reduceBlocks(blockState(input), { type: "tighten" }).commands[0].change).toEqual({ type: "triggers", frames });
    expect(reduceBlocks(blockState(map(frames)), { type: "tighten" }).commands).toEqual([]);
    expect(reduceBlocks(blockState(map([0])), { type: "tighten" }).commands).toEqual([]);
  });
  it("existing starts and Whole on an uncut sound are quiet no-ops, including at the snap threshold", () => {
    const uncut = blockState({ ...sound, slices: sound.slices.slice(0, 1), playback: { mode: "whole" } });
    expect(reduceBlocks(uncut, { type: "whole" })).toEqual({ state: uncut, handled: true, commands: [] });
    const before = initial();
    expect(reduceBlocks(before, { type: "cut", frame: 10000 })).toEqual({ state: before, handled: true, commands: [] });
    expect(reduceBlocks(before, { type: "knife", time: 23900, snapFrames: 100 }).commands[0].change)
      .toMatchObject({ starts: [0, 10000, 21500, 30000] });
    expect(reduceBlocks(before, { type: "knife", time: 23899, snapFrames: 100 }).commands[0].change)
      .toMatchObject({ starts: [0, 10000, 21399, 30000] });
  });

  it("moves timing by a sixteenth or a millisecond and never crosses another trigger", () => {
    const state = select(second);
    expect(key(state, "ArrowRight", "flag").commands[0].change).toEqual({ type: "triggers", frames: [0, 18_500, 31_000] });
    expect(key(state, "ArrowLeft", "flag", { shiftKey: true }).commands[0].change)
      .toEqual({ type: "triggers", frames: [0, 12_452, 31_000] });
    expect(key(select(first), "ArrowRight", "flag").commands).toEqual([]);
    const start = next(state, { type: "begin", field: "trigger", pointer: 1 });
    const move = (delta: number, altKey = false) => next(start, { type: "move", pointer: 1, delta, altKey, snapFrames: 200 }).drag?.preview;
    expect(move(-400)).toMatchObject({ frames: [0, 12_000, 31_000] });
    expect(move(-400, true)).toMatchObject({ frames: [0, 12_100, 31_000] });
    expect(move(50_000)).toMatchObject({ frames: [0, 30_999, 31_000] });
    expect(move(-50_000)).toMatchObject({ frames: [0, 1, 31_000] });
  });

  it("uses source frames for cutting and joining, and protects the assigned slice", () => {
    expect(key(select(last), "Delete", "flag").commands[0].change).toEqual({ type: "recut", starts: [0, 10_000] });
    const blocked = key(select(second), "Delete", "flag");
    expect(blocked.commands).toEqual([]);
    expect(blocked.blocked).toBe("one");
    const free = reduceBlocks(initial(), { type: "knife", time: 23_950, altKey: true, snapFrames: 100 });
    expect(free.commands[0].change).toEqual({ type: "recut", starts: [0, 10_000, 21_450, 30_000] });
    expect(reduceBlocks(initial(), { type: "knife", time: 23_950, snapFrames: 100 }).commands[0].change)
      .toEqual({ type: "recut", starts: [0, 10_000, 21_500, 30_000] });
    for (const frame of [0, 10_000, 48_000, NaN]) expect(reduceBlocks(initial(), { type: "cut", frame }).commands).toEqual([]);
  });
});

describe("Cut proposals and source trim", () => {
  const whole = () => blockState({ ...sound, playback: { mode: "whole" } });

  it("chooses the strongest hits, breaking ties in time order, without changing analysis", () => {
    const hits = [2, 9, 3, 5, 5, 7].map((strength, i) => ({ frame: i * 100, strength }));
    expect(hitStarts(hits, 3)).toEqual([0, 100, 300, 500]);
    expect(hitStarts(hits, 1)).toEqual([0, 100]);
    expect(hitStarts(hits, 6)).toEqual([0, 100, 200, 300, 400, 500]);
    expect(hits.map(h => h.frame)).toEqual([0, 100, 200, 300, 400, 500]);
  });

  it("ignores silence, hidden tails and the terminal frame but lets a one-frame slice survive", () => {
    const shifted = whole();
    expect(reduceBlocks(shifted, { type: "knife", time: 11500 }).commands).toEqual([]);
    expect(reduceBlocks(shifted, { type: "cut", frame: 29000 }).commands).toEqual([]);
    const plain = blockState({ ...shifted.sound, slices: [sound.slices[0]] });
    for (const frame of [48000, 48001]) {
      expect(reduceBlocks(plain, { type: "cut", frame })).toEqual({ state: plain, commands: [], handled: true });
    }
    expect(reduceBlocks(plain, { type: "cut", frame: 47999 }).commands[0].change)
      .toEqual({ type: "recut", starts: [0, 47999] });
  });

  it("drops the same clipped tail from Hits and Grid", () => {
    const shifted = blockState({ ...whole().sound, slices: [sound.slices[0], { ...sound.slices[1], start: 12000, trigger: 30000 }] });
    expect(reduceBlocks(shifted, { type: "knife", time: 47999, snapFrames: 10 }).commands).toEqual([]);
    expect(reduceBlocks(shifted, { type: "knife", time: 31000 }).commands[0].change)
      .toEqual({ type: "recut", starts: [0, 12000, 13000] });
    for (const gesture of [{ type: "hits", starts: [0, 12000, 24000, 36000] }, { type: "grid", division: 8 }] as const) {
      expect(reduceBlocks(shifted, gesture).commands[0].change).toEqual({ type: "recut", starts: [0, 12000, 24000] });
    }
  });

  // Recorded from SliceMap::recut with no reserved keys at 96,000 frames.
  it.each([
    [[0,30000], [0,10000], [0,24000,48000,72000], [0,24000,48000,72000], [60,61,62,63]],
    [[0,30000], [0,50000], [0,30000,45000,90000,93000], [0,50000,65000,95998,95999], [60,61,62,63,64]],
    [[0,24000,48000], [0,35000,35001], [0,24000,48000,60000], [0,35000,35001,47001], [60,61,62,63]],
    [[0,24000,54000], [0,38000,62000], [0,24000,48000,72000], [0,38000,62000,86000], [60,61,62,63]],
    [[0,24000,48000], [0,16000,60000], [0,24000,30000,48000,94000], [0,16000,22000,60000,95999], [60,61,63,62,64]],
    [[0,30000], [0,10000], [0,5000,15000,25000], [0,5000,15000,25000], [60,61,62,63]],
  ])("predicts native trigger positions and survivor keys for %j at %j", (original, triggers, starts, expected, keys) => {
    const slices = original.map((start, i) => ({ ...sound.slices[i], start, trigger: triggers[i], key: 60 + i }));
    const rows = predictRecut({ ...sound, frames: 96000, slices }, starts);
    expect(rows.map(r => r.trigger)).toEqual(expected);
    expect(rows.map(r => r.key)).toEqual(starts.map((at, i) => original.includes(at) ? keys[i] : undefined));
  });

  it("brings back starts that were hidden only by a discarded flag", () => {
    const previous = { ...whole().sound, frames: 96000, slices: [sound.slices[0], { ...sound.slices[1], start: 30000, trigger: 10000 }] };
    const grid = gridPlan(previous, 4);
    expect(grid.starts).toEqual([0, 24000, 48000, 72000]);
    expect(grid.count).toBe(4);
    const starts = [0, 5000, 15000, 25000];
    expect(reduceBlocks(blockState(previous), { type: "hits", starts }).commands[0].change).toEqual({ type: "recut", starts });
  });

  it("keeps adjacent survivors and omits the starts that could only play by displacing them", () => {
    const previous = { ...whole().sound, frames: 96000, slices: sound.slices.map((s, i) =>
      ({ ...s, start: [0, 24000, 48000][i], trigger: [0, 35000, 35001][i] })) };
    const proposed = [0, 24000, 33000, 36000, 48000, 60000];
    expect(reduceBlocks(blockState(previous), { type: "hits", starts: proposed }).commands[0].change)
      .toEqual({ type: "recut", starts: [0, 24000, 48000, 60000] });
  });

  it("uses absolute grid frames at fractional tempos and never truncates the map", () => {
    const state = blockState({ ...whole().sound, slices: [sound.slices[0]], bpm: 137, rate: 44_100 });
    for (const division of [4, 8, 16] as const) {
      const change = reduceBlocks(state, { type: "grid", division }).commands[0].change;
      if (change.type !== "recut") throw Error("expected a grid");
      expect(change.starts).toHaveLength(Math.ceil(48_000 * 137 * division / (44_100 * 240)));
      change.starts.forEach((start, i) => expect(start).toBe(Math.round(i * 44_100 * 240 / (137 * division))));
    }
    const grid = (frames: number) => reduceBlocks(blockState({ ...whole().sound, frames, slices: [sound.slices[0]] }), { type: "grid", division: 16 });
    expect(grid(64 * 6000).commands[0].change).toMatchObject({ starts: Array.from({ length: 64 }, (_, i) => i * 6000) });
    expect(grid(64 * 6000 + 1)).toMatchObject({ commands: [], blocked: "capacity" });
  });

  it("only Whole or an explicit join can remove the last cut", () => {
    for (const starts of [[], [0], [1, 200], [0, 40, 40], [0, 40, 12], [0, 48_000]]) {
      expect(reduceBlocks(whole(), { type: "hits", starts })).toMatchObject({ commands: [], blocked: "boundaries" });
    }
    const slow = blockState({ ...whole().sound, bpm: 30 });
    expect(reduceBlocks(slow, { type: "grid", division: 4 })).toMatchObject({ commands: [], blocked: "boundaries" });
    expect(reduceBlocks(whole(), { type: "whole" }).commands[0].change).toEqual({ type: "recut", starts: [0] });
    expect(reduceBlocks(blockState({ ...whole().sound, slices: [sound.slices[0]] }), { type: "hits", starts: [0, 1, 47_999] }).commands[0].change)
      .toEqual({ type: "recut", starts: [0, 1, 47_999] });
    const pair = blockState({ ...sound, slices: sound.slices.slice(0, 2) });
    expect(reduceBlocks(pair, { type: "join" }).commands[0].change).toEqual({ type: "recut", starts: [0] });
  });

  it("leaves at least one source frame between trim markers without moving the cuts", () => {
    for (const [field, delta, start, end] of [
      ["start", -5000, 0, 42_000], ["start", 80_000, 41_999, 42_000],
      ["end", -80_000, 200, 201], ["end", 80_000, 200, 48_000],
    ] as const) {
      const down = next(initial(), { type: "begin", pointer: 3, field });
      const move = next(down, { type: "move", pointer: 3, delta });
      expect(move.drag?.preview).toEqual({ type: "trim", start, end });
      expect(reduceBlocks(move, { type: "cancel", pointer: 3 })).toMatchObject({ commands: [], state: { drag: null, sound } });
    }
  });

  it("rejects invalid deltas and never writes an unchanged setting", () => {
    for (const delta of [Infinity, -Infinity, NaN, 0, 0.1]) {
      expect(reduceBlocks(initial(), { type: "adjust", field: "cents", delta }).commands).toEqual([]);
    }
    expect(reduceBlocks(initial(), { type: "playback", mode: "one" }).commands).toEqual([]);
    expect(reduceBlocks(whole(), { type: "hits", starts: [0, 10_000, 30_000] }).commands).toEqual([]);
  });
});
