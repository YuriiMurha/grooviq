import { afterEach, expect, it, vi } from "vitest";
import type { MeterSource } from "./mixerModel";
import { createMixerStripMeters } from "./mixerStripMeters";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  let nextFrame = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const schedule = vi.fn((draw: FrameRequestCallback) => {
    frames.set(++nextFrame, draw);
    return nextFrame;
  });
  vi.stubGlobal("requestAnimationFrame", schedule);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const flush = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const draw of pending) draw(performance.now());
  };
  return { meters: createMixerStripMeters(), schedule, flush };
}

function feed() {
  const values = new Map<string, { left: number; right: number; expiresAt: number }>();
  const listeners = new Set<(id?: string) => void>();
  const source: MeterSource = {
    read(id, out, time = performance.now()) {
      const value = values.get(id);
      if (!value || time >= value.expiresAt) return null;
      out[0] = value.left;
      out[1] = value.right;
      return value.expiresAt;
    },
    subscribePeaks(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    source,
    listeners,
    publish(id: string, left: number, right: number, expiresAt: number, wholeCache = false) {
      values.set(id, { left, right, expiresAt });
      for (const listener of listeners) listener(wholeCache ? undefined : id);
    },
  };
}

it("keeps a capped level quiet, refreshes its deadline and wakes when that deadline expires", () => {
  const { meters, schedule, flush } = setup();
  const { source, publish } = feed();
  const paint = vi.fn();
  meters.setStrip("drums", paint);
  meters.connect(source);
  publish("drums", 1.25, 0, 250);
  flush();
  expect(paint).toHaveBeenLastCalledWith(1, 0, 1);
  expect(schedule).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(200);
  publish("drums", 1.5, 0, 450);
  vi.advanceTimersByTime(249);
  expect(schedule).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(schedule).toHaveBeenCalledTimes(2);
  flush();
  expect(paint.mock.calls).toEqual([[1, 0, 1], [0, 0, 0]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("draws an available level into a new ref and retires frames, deadlines and listeners on disconnect", () => {
  const { meters, schedule, flush } = setup();
  const previous = feed();
  const replacement = feed();
  const paint = vi.fn();
  previous.publish("drums", 1, 1, 250);
  const disconnect = meters.connect(previous.source);
  meters.setStrip("drums", paint);
  flush();
  expect(paint).toHaveBeenLastCalledWith(1, 1, 3);

  previous.publish("drums", 0.5, 0, 250);
  disconnect();
  flush();
  expect(paint).toHaveBeenCalledTimes(1);
  expect(previous.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  meters.connect(replacement.source);
  flush();
  expect(paint).toHaveBeenLastCalledWith(0, 0, 0);

  meters.setStrip("drums", null);
  const count = schedule.mock.calls.length;
  previous.publish("drums", 1, 1, 250);
  replacement.publish("drums", 1, 1, 250);
  expect(schedule).toHaveBeenCalledTimes(count);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps each channel's highest packet for one paint even if the latest packet is silent", () => {
  const { meters, schedule, flush } = setup();
  const { source, publish } = feed();
  const paint = vi.fn();
  meters.setStrip("master", paint);
  meters.connect(source);
  flush();
  paint.mockClear();
  schedule.mockClear();
  publish("master", 1.25, 0, 250);
  publish("master", 0, 0.1, 251);
  publish("master", 0, 0, 252);
  expect(schedule).toHaveBeenCalledTimes(1);
  flush();
  expect(paint).toHaveBeenCalledTimes(1);
  expect(paint.mock.calls[0][0]).toBe(1);
  expect(paint.mock.calls[0][1]).toBeCloseTo(2 / 3);
  expect(paint.mock.calls[0][2]).toBe(1);
  flush();
  expect(paint).toHaveBeenLastCalledWith(0, 0, 0);
  flush();
  expect(paint).toHaveBeenCalledTimes(2);
});

it("uses the latest polled track snapshot while keeping a pending Master peak", () => {
  const { meters, flush } = setup();
  const { source, publish } = feed();
  const track = vi.fn(), master = vi.fn();
  meters.setStrip("track", track);
  meters.setStrip("master", master);
  meters.connect(source);
  publish("master", 1, 0, 250);
  publish("master", 0, 0, 251);
  publish("track", 1, 1, 252, true);
  publish("track", 0, 0, 253, true);
  flush();
  expect(track).toHaveBeenLastCalledWith(0, 0, 0);
  expect(master).toHaveBeenLastCalledWith(1, 0, 1);
});

it("does not extend an earlier peak with a quieter packet or a new connection", () => {
  const { meters, flush } = setup();
  const { source, publish } = feed();
  const paint = vi.fn();
  meters.setStrip("master", paint);
  const disconnect = meters.connect(source);
  publish("master", 2, 0, 250);
  vi.advanceTimersByTime(245);
  publish("master", 0, 1, 495);
  vi.advanceTimersByTime(5);
  flush();
  expect(paint).toHaveBeenLastCalledWith(0, 1, 2);
  publish("master", 2, 2, 500);
  disconnect();
  const replacement = feed();
  replacement.publish("master", 0.1, 0, 510);
  meters.connect(replacement.source);
  flush();
  expect(paint.mock.calls.at(-1)?.[0]).toBeCloseTo(2 / 3);
  expect(paint.mock.calls.at(-1)?.slice(1)).toEqual([0, 0]);
});
