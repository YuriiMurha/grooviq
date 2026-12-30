import { afterEach, expect, it, vi } from "vitest";
import { loadDetail } from "./blockPeaks";

afterEach(() => vi.useRealTimers());

it("stops a superseded request before reading the next range", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const next = vi.fn();
  const cancel = loadDetail(async live => { await first; if (live()) next(); }, vi.fn());
  await vi.advanceTimersByTimeAsync(100);
  cancel();
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(next).not.toHaveBeenCalled();
});

it("coalesces zoom, skips superseded ranges in the queue and ignores late replies", async () => {
  vi.useFakeTimers();
  let resolve!: (data: Float32Array) => void;
  const held = new Promise<Float32Array>(r => { resolve = r; });
  const slow = vi.fn(() => held);
  const draw = vi.fn();
  const skip = vi.fn(async () => new Float32Array([0, 0]));
  const last = vi.fn(async () => new Float32Array([-1, 1]));

  const moving = loadDetail(skip, draw);
  await vi.advanceTimersByTimeAsync(99);
  moving();
  const previous = loadDetail(slow, draw);
  await vi.advanceTimersByTimeAsync(100);
  expect(slow).toHaveBeenCalledOnce();
  const queued = loadDetail(skip, draw);
  loadDetail(last, draw);
  await vi.advanceTimersByTimeAsync(150);
  expect(last).not.toHaveBeenCalled();
  previous();
  queued();
  resolve(new Float32Array([0, 1]));
  await vi.advanceTimersByTimeAsync(0);
  expect(skip).not.toHaveBeenCalled();
  expect(last).toHaveBeenCalledOnce();
  expect(draw).toHaveBeenCalledExactlyOnceWith(new Float32Array([-1, 1]));
});

it("retains the overview after a refusal and releases the next window", async () => {
  vi.useFakeTimers();
  const result = vi.fn();
  loadDetail(async () => { throw Error("Busy"); }, result);
  loadDetail(async () => new Float32Array([0, 0]), result);
  await vi.advanceTimersByTimeAsync(100);
  expect(result.mock.calls).toEqual([[null], [new Float32Array([0, 0])]]);
});
