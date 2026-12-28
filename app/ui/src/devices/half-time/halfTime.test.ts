import { expect, test } from "vitest";
import params from "../../../../../tests/fixtures/effect-params.json";
import presets from "../../../../../tests/fixtures/effect-presets.json";
import { INIT, PARAMS, keepLastReading, sample, signalPlot, ticks, timing, transport, validBank, windowUnits } from "./halfTime";

test("the bank follows the native order and rejects invalid settings before drawing or editing", () => {
  expect(PARAMS).toEqual(params.half_time);
  for (const bank of [INIT, ...Object.values(presets.half_time)]) expect(validBank(bank)).toBe(true);
  for (const bad of [[], INIT.slice(1), [...INIT, 0], [1, 4, 25, 1, 0, 120],
    [0, 1, NaN, 1, 0, 120], [0, 1, 10, 1, Infinity, 120]]) expect(validBank(bad)).toBe(false);
});

test("capture is tempo-locked and reads only the first half or quarter of a window", () => {
  expect(timing(INIT, 96)).toMatchObject({ seconds: 2.5, sourceSeconds: 1.25 });
  expect(timing(presets.half_time["Low Orbit"], 120)).toMatchObject({ seconds: 4, sourceSeconds: 1 });
  expect(timing(presets.half_time["Pocket Shift"], NaN)).toMatchObject({ seconds: 1, sourceSeconds: 0.5 });
  expect(timing([0.5, 2.5, 0, 1, 0, 100], 0)).toMatchObject({ seconds: 4.8, sourceSeconds: 1.2 });
});

test("only 4/4 uses bar units, and the other meters expose the same fixed quarter-note lengths", () => {
  expect(windowUnits({ beats: 4, unit: 4 }).counts).toBeUndefined();
  for (const [beats, unit] of [[3, 4], [4, 8], [6, 8], [2, 2]]) {
    const { counts } = windowUnits({ beats, unit });
    expect(counts).toEqual([1, 2, 4, 8]);
    expect(counts?.map((_, i) => timing([0, i, 25, 1, 0, 120], 120).seconds)).toEqual([0.5, 1, 2, 4]);
  }
});

test("every playback subdivision lines up with its source at both speed and tempo extremes", () => {
  for (const bpm of [20, 400]) for (const speed of [0, 1]) for (const window of [0, 1, 2, 3]) {
    const model = timing([speed, window, 0, 1, 0, 120], bpm);
    const record = ticks(model, false);
    const replay = ticks(model, true);
    expect(record.filter(t => t.beat)).toHaveLength(2 ** window);
    expect(replay).toHaveLength(record.length / (speed ? 4 : 2));
    replay.forEach(({ x, beat }, i) => expect(record[i]).toEqual({ x: x * model.ratio, beat }));
    expect(model.seconds).toBe(60 * 2 ** window / bpm);
  }
});

test("a missing or stale transport cannot admit peaks", () => {
  const frame = { receivedAt: 50, playing: true, frames: 1n, peak: [0, 0] as [number, number],
    faults: 0, guardHits: 0, outputLatencyFrames: 0, tone: false, positionTicks: 0n, appliedSeekId: 0n };
  expect(transport(null, 50)).toBe("unavailable");
  expect(transport(frame, 299)).toBe("playing");
  expect(transport({ ...frame, playing: false }, 299)).toBe("stopped");
  expect(transport(frame, 300)).toBe("unavailable");
});

test("only a held reading survives the first 250 ms after an edit", () => {
  expect(keepLastReading(false, 500, 500)).toBe(false);
  expect(keepLastReading(true, 500, 749)).toBe(true);
  expect(keepLastReading(true, 500, 750)).toBe(false);
  expect(keepLastReading(true, 500, 751)).toBe(false);
});

test("each observed pair stays aligned and missing bins stay empty", () => {
  const point = sample({ generation: 1, revision: 1, insert: 1, track: 0, lease: 1n, mixRevision: 1n,
    frames: 64n, before: [0.2, 1], after: [0.1, 0] }, 1500);
  expect(point).toEqual({ time: 1500, before: 1, after: 0.1 });
  expect(signalPlot([], 1)).toEqual([]);
  expect(signalPlot([point], 1)).toEqual([{ x: 400, input: 12, output: 32 }]);
  expect(signalPlot([{ ...point, time: 499 }, { time: 750, before: 0, after: 8 }, point], 1)).toEqual([
    { x: 100, input: 60, output: 0 }, { x: 400, input: 12, output: 32 },
  ]);
});
