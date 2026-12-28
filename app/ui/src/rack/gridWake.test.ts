import { describe, expect, it, vi } from "vitest";
import { createGridWake } from "./gridWake";

function setup(hits: number[] = []) {
  let nextId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const request = (callback: FrameRequestCallback) => {
    const id = nextId++;
    frames.set(id, callback);
    return id;
  };
  const cancel = (id: number) => { frames.delete(id); };
  const advance = () => {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((frame) => frame(0));
  };
  let position: number | null = null;
  let still = false;
  const draw = vi.fn<(step: number | null, flash: number, changed: boolean) => boolean>(() => true);
  const playhead = { read: () => position, hit: (step: number) => hits.includes(step), still: () => still };
  const wake = createGridWake(playhead, draw, request, cancel);
  return {
    frames, advance, draw, wake,
    setPosition: (steps: number | null) => { position = steps; },
    setStill: (on: boolean) => { still = on; },
    /** One frame at each position. */
    play: (positions: (number | null)[]) => {
      for (const steps of positions) {
        position = steps;
        advance();
      }
    },
  };
}

/** A step at 60 Hz and 30 BPM: 30 frames. */
const throughStep = (step: number) => Array.from({ length: 30 }, (_, frame) => step + frame / 30);

describe("grid wake", () => {
  it("coalesces dirty changes and returns to rest after painting", () => {
    const { frames, advance, draw, wake } = setup();
    expect(frames.size).toBe(0);
    wake.markDirty();
    wake.markDirty();
    expect(frames.size).toBe(1);
    advance();
    expect(draw.mock.calls).toEqual([[null, 0, true]]);
    expect(frames.size).toBe(0);
    wake.markDirty();
    advance();
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it("draws a column without a hit once a step and clears once on stop", () => {
    const { frames, draw, wake, play } = setup();
    wake.startPlayback();
    play(throughStep(1));
    expect(frames.size).toBe(1);
    expect(draw.mock.calls).toEqual([[1, 0, false]]);
    play([...throughStep(2), null]);
    expect(draw.mock.calls).toEqual([[1, 0, false], [2, 0, false], [null, 0, false]]);
    expect(frames.size).toBe(0);
  });

  it("draws while a hit fades, without rebuilding the cells, and stops when the change is too small to see", () => {
    const { draw, wake, play } = setup([4]);
    wake.startPlayback();
    play(throughStep(4));
    const fade = draw.mock.calls.map(([, flash]) => flash);
    expect(draw.mock.calls.every(([step, , changed]) => step === 4 && !changed)).toBe(true);
    expect(fade[0]).toBeCloseTo(0.95, 2);
    expect(fade.at(-1)).toBeCloseTo(0.455, 2);
    for (let i = 1; i < fade.length; i++) expect(fade[i - 1] - fade[i]).toBeGreaterThan(0.999 / 255);
    // Every frame at first, then fewer, and none in the last tenth of the step.
    expect(fade.length).toBeGreaterThan(15);
    expect(fade.length).toBeLessThan(27);
    draw.mockClear();
    play([4.9, 4.95, 4.99]);
    expect(draw).not.toHaveBeenCalled();
    // The next step has no hit: one draw, and nothing left to fade.
    play(throughStep(5));
    expect(draw.mock.calls).toEqual([[5, 0, false]]);
  });

  it("with reduced motion a hit draws once, and a change of the setting shows on the next frame", () => {
    const { draw, wake, play, setStill } = setup([4]);
    setStill(true);
    wake.startPlayback();
    play(throughStep(4));
    expect(draw.mock.calls).toEqual([[4, 0.6, false]]);
    setStill(false);
    play([4.99]);
    expect(draw.mock.calls.at(-1)![1]).toBeCloseTo(0.455, 2);
    setStill(true);
    play([4.99]);
    expect(draw.mock.calls.at(-1)).toEqual([4, 0.6, false]);
    expect(draw).toHaveBeenCalledTimes(3);
  });

  it("says when the cells changed, until a draw has shown it", () => {
    const { draw, wake, play } = setup([4]);
    wake.startPlayback();
    play([4]);
    draw.mockClear();
    draw.mockReturnValueOnce(false);
    wake.markDirty();
    play([4, 4, 4]);
    expect(draw.mock.calls.map(([, , changed]) => changed)).toEqual([true, true]);
  });

  it("sleeps when the renderer cannot draw at rest and cancels a queued wake", () => {
    const { frames, advance, draw, wake } = setup();
    draw.mockReturnValueOnce(false);
    wake.markDirty();
    advance();
    expect(frames.size).toBe(0);
    wake.markDirty(); // a restored renderer asks to draw again
    advance();
    expect(draw).toHaveBeenCalledTimes(2);
    wake.markDirty();
    wake.cancel();
    advance();
    expect(draw).toHaveBeenCalledTimes(2);
  });
});
