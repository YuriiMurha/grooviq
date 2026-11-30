import { describe, expect, it, vi } from "vitest";
import { createGridWake } from "./gridWake";

function setup() {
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
  let playhead: number | null = null;
  const draw = vi.fn<(playhead: number | null) => boolean>(() => true);
  const wake = createGridWake(() => playhead, draw, request, cancel);
  return { frames, advance, draw, wake, setPlayhead: (step: number | null) => { playhead = step; } };
}

describe("grid wake", () => {
  it("coalesces dirty changes and returns to rest after painting", () => {
    const { frames, advance, draw, wake } = setup();
    expect(frames.size).toBe(0);
    wake.markDirty();
    wake.markDirty();
    expect(frames.size).toBe(1);
    advance();
    expect(draw.mock.calls).toEqual([[null]]);
    expect(frames.size).toBe(0);
    wake.markDirty();
    advance();
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it("polls during playback, draws on a step change and clears once on stop", () => {
    const { frames, advance, draw, wake, setPlayhead } = setup();
    wake.markDirty();
    advance();
    draw.mockClear();

    setPlayhead(1);
    wake.startPlayback();
    advance();
    expect(frames.size).toBe(1);
    advance();
    expect(draw.mock.calls).toEqual([[1]]);
    setPlayhead(2);
    advance();
    setPlayhead(null);
    advance();
    expect(draw.mock.calls).toEqual([[1], [2], [null]]);
    expect(frames.size).toBe(0);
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
