import { describe, expect, it, vi } from "vitest";
import { createGridWake } from "./gridWake";

/** `onsets`: per step with a hit, how many ticks late it sounds. */
function setup(onsets: Record<number, number> = {}, follow?: (step: number) => boolean) {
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
  let position: number | null | undefined = null;
  let still = false;
  const draw = vi.fn<(step: number | null, flash: number, changed: boolean) => boolean>(() => true);
  const playhead = { read: () => position, onset: (step: number) => onsets[step] ?? null, still: () => still, follow };
  const wake = createGridWake(playhead, draw, request, cancel);
  return {
    frames, advance, draw, wake,
    setStill: (on: boolean) => { still = on; },
    /** One frame at each position, in ticks. */
    play: (positions: (number | null | undefined)[]) => {
      for (const ticks of positions) {
        position = ticks;
        advance();
      }
    },
  };
}

/** A step (240 ticks) at 60 Hz and 30 BPM: 30 frames. */
const throughStep = (step: number) => Array.from({ length: 30 }, (_, frame) => step * 240 + frame * 8);

describe("grid wake", () => {
  it("catches up to the latest held step without waiting for a hit or redrawing it", () => {
    let held = true;
    const follow = vi.fn<(step: number) => boolean>(() => !held);
    const { draw, wake, play } = setup({}, follow);
    wake.startPlayback();
    play([40 * 240, 41 * 240]);
    held = false;
    play([41 * 240, 41 * 240]);
    expect(follow.mock.calls).toEqual([[40], [41], [41]]);
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it("discards a held page on stop and follows a restart on the same step", () => {
    const follow = vi.fn<(step: number) => boolean>(() => false);
    const { wake, play } = setup({}, follow);
    wake.startPlayback();
    play([40 * 240, null]);
    expect(follow.mock.calls).toEqual([[40]]);
    follow.mockReturnValue(true);
    wake.startPlayback();
    play([0]);
    wake.startPlayback();
    play([0]);
    expect(follow.mock.calls).toEqual([[40], [0], [0]]);
  });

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

  it("keeps polling gaps without drawing and reaches the next audible clip", () => {
    const { frames, draw, wake, play } = setup();
    wake.startPlayback();
    play([undefined, undefined, 480, undefined, undefined, 720, null]);
    expect(draw.mock.calls).toEqual([[2, 0, false], [null, 0, false], [3, 0, false], [null, 0, false]]);
    expect(frames.size).toBe(0);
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
    const { draw, wake, play } = setup({ 4: 0 });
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
    play([1176, 1188, 1198]);
    expect(draw).not.toHaveBeenCalled();
    // The next step has no hit: one draw, and nothing left to fade.
    play(throughStep(5));
    expect(draw.mock.calls).toEqual([[5, 0, false]]);
  });

  it("a swung hit flashes when it sounds, in every loop, until the next step cuts it off", () => {
    // Step 15 sounds 80 ticks late; step 0 has a hit on time.
    const { draw, wake, play } = setup({ 15: 80, 0: 0 });
    wake.startPlayback();
    for (const loop of ["first", "second"]) {
      draw.mockClear();
      play([3600, 3640, 3679]);
      expect(draw.mock.calls, `the column waits in the ${loop} loop`).toEqual([[15, 0, false]]);
      play([3680, 3680 + 24, 3839, 0]);
      const flashes = draw.mock.calls.slice(1);
      expect(flashes.map(([step]) => step)).toEqual([15, 15, 15, 0]);
      // The whole curve from the onset: 0.95 on the hit, 0.753 a tenth of a step later.
      [0.95, 0.753, 0.468, 0.95].forEach((white, i) => expect(flashes[i][1]).toBeCloseTo(white, 2));
    }
  });

  it("the column waits on the first step, without a flash, until the start of playback is heard", () => {
    const { draw, wake, play } = setup({ 0: 0 });
    wake.startPlayback();
    play([-500, -192, -1]);
    expect(draw.mock.calls).toEqual([[0, 0, false]]);
    play([0]);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(draw.mock.calls[1][1]).toBeCloseTo(0.95, 2);
  });

  it("with reduced motion a hit draws once, when it sounds, and a change of the setting shows on the next frame", () => {
    const { draw, wake, play, setStill } = setup({ 4: 0, 5: 60 });
    setStill(true);
    wake.startPlayback();
    play(throughStep(4));
    expect(draw.mock.calls).toEqual([[4, 0.6, false]]);
    setStill(false);
    play([1198]);
    expect(draw.mock.calls.at(-1)![1]).toBeCloseTo(0.455, 2);
    setStill(true);
    play([1198]);
    expect(draw.mock.calls.at(-1)).toEqual([4, 0.6, false]);
    expect(draw).toHaveBeenCalledTimes(3);
    draw.mockClear();
    play(throughStep(5));
    expect(draw.mock.calls).toEqual([[5, 0, false], [5, 0.6, false]]);
  });

  it("says when the cells changed, until a draw has shown it", () => {
    const { draw, wake, play } = setup({ 4: 0 });
    wake.startPlayback();
    play([960]);
    draw.mockClear();
    draw.mockReturnValueOnce(false);
    wake.markDirty();
    play([960, 960, 960]);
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
