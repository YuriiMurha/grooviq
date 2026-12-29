import { afterEach, expect, it, vi } from "vitest";
import { closeRequests } from "./closeRequest";
import { isProjectTransitioning } from "./pending";

afterEach(() => vi.useRealTimers());

function setup(busy = false) {
  vi.useFakeTimers();
  const flow = { current: busy };
  const ask = vi.fn(() => [flow.current, isProjectTransitioning()]);
  const leave = vi.fn();
  const settle = vi.fn<(signal: AbortSignal) => Promise<{ dirty: boolean } | false>>();
  return { ...closeRequests(flow, settle, ask, leave), ask, leave, settle, flow };
}

it.each([[true, false], [false, true], [true, true]])("asks immediately for busy=%s, dirty=%s", (busy, dirty) => {
  const close = setup(busy);
  close.request(dirty);
  expect(close.ask).toHaveBeenCalledOnce();
  expect(close.settle).not.toHaveBeenCalled();
  expect(close.flow.current).toBe(busy);
  expect(close.leave).not.toHaveBeenCalled();
});

it.each(["clean", "dirty", "refused", "failed"])("decides a %s answer without waiting for the deadline", async outcome => {
  const close = setup();
  if (outcome === "failed") close.settle.mockRejectedValue(new Error("read failed"));
  else close.settle.mockResolvedValue(outcome === "refused" ? false : { dirty: outcome === "dirty" });
  close.request(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(close.leave).toHaveBeenCalledTimes(outcome === "clean" ? 1 : 0);
  expect(close.ask).toHaveBeenCalledTimes(outcome === "clean" ? 0 : 1);
  expect(close.flow.current || isProjectTransitioning()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["deadline", "second close"])("releases the transition before asking on %s and ignores a late clean reply", async reason => {
  const close = setup();
  let resolve!: (value: { dirty: boolean }) => void;
  close.settle.mockImplementation(() => new Promise(done => { resolve = done; }));
  close.request(false);
  await vi.advanceTimersByTimeAsync(1999);
  expect(close.flow.current && isProjectTransitioning()).toBe(true);
  expect(close.ask).not.toHaveBeenCalled();
  if (reason === "deadline") await vi.advanceTimersByTimeAsync(1);
  else close.request(false);
  expect(close.ask).toHaveReturnedWith([false, false]);
  expect(close.settle.mock.calls[0][0].aborted).toBe(true);
  resolve({ dirty: false });
  await vi.runAllTimersAsync();
  expect(close.leave).not.toHaveBeenCalled();
  expect(close.ask).toHaveBeenCalledOnce();
});
