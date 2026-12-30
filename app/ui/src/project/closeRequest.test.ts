import { afterEach, expect, it, vi } from "vitest";
import { settlePattern } from "../api/patterns";
import { closeRequests, recoveryClose, settleForClose } from "./closeRequest";
import { isProjectTransitioning } from "./pending";

vi.mock("../api/patterns", () => ({ settlePattern: vi.fn(async () => ({ status: "refused" })) }));

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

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
  close.request(dirty, false);
  expect(close.ask).toHaveBeenCalledOnce();
  expect(close.settle).not.toHaveBeenCalled();
  expect(close.flow.current).toBe(busy);
  expect(close.leave).not.toHaveBeenCalled();
});

it.each(["clean", "dirty", "refused", "failed"])("decides a %s answer without waiting for the deadline", async outcome => {
  const close = setup();
  if (outcome === "failed") close.settle.mockRejectedValue(new Error("read failed"));
  else close.settle.mockResolvedValue(outcome === "refused" ? false : { dirty: outcome === "dirty" });
  close.request(false, false);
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
  close.request(false, false);
  await vi.advanceTimersByTimeAsync(1999);
  expect(close.flow.current && isProjectTransitioning()).toBe(true);
  expect(close.ask).not.toHaveBeenCalled();
  if (reason === "deadline") await vi.advanceTimersByTimeAsync(1);
  else close.request(false, false);
  expect(close.ask).toHaveReturnedWith([false, false]);
  expect(close.settle.mock.calls[0][0].aborted).toBe(true);
  resolve({ dirty: false });
  await vi.runAllTimersAsync();
  expect(close.leave).not.toHaveBeenCalled();
  expect(close.ask).toHaveBeenCalledOnce();
});

it("does not start another check behind the close question that could leave after Cancel", async () => {
  const close = setup();
  close.settle.mockResolvedValueOnce(false).mockResolvedValue({ dirty: false });
  close.request(false, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(close.ask).toHaveBeenCalledOnce();
  close.request(false, true);
  // Cancel dismisses the question before a second check could answer.
  await vi.runAllTimersAsync();
  expect(close.leave).not.toHaveBeenCalled();
  expect(close.settle).toHaveBeenCalledOnce();
  expect(close.ask).toHaveBeenCalledOnce();
});

it("does not touch a new recording when edits finish after the close check was abandoned", async () => {
  const controller = new AbortController();
  const result = settleForClose(controller.signal, async () => true, vi.fn());
  controller.abort();
  expect(await result).toBe(false);
  expect(settlePattern).not.toHaveBeenCalled();
});

it("asks about a changed project without settling edits or reading patterns", () => {
  const settle = vi.fn(async () => true);
  const ask = vi.fn();
  const close = closeRequests({ current: false }, signal => settleForClose(signal, settle, vi.fn()), ask, vi.fn());
  close.request(true, false);
  expect(ask).toHaveBeenCalledOnce();
  expect(settle).not.toHaveBeenCalled();
  expect(settlePattern).not.toHaveBeenCalled();
});

it("keeps a close request when recovery Save starts during the check", async () => {
  vi.useFakeTimers();
  const ask = vi.fn();
  const leave = vi.fn(async () => {});
  vi.mocked(settlePattern, { partial: true, deep: true }).mockResolvedValueOnce({
    status: "applied", state: { view: { dirty: false } },
  });
  const guard = recoveryClose(Promise.resolve(true), ask, leave, vi.fn());
  guard.request();
  await guard.save(async () => true);
  await vi.runAllTimersAsync();
  expect(leave).toHaveBeenCalledOnce();
  expect(ask).not.toHaveBeenCalled();
  guard.stop();
});

it("recovery waits two seconds for edits and a later close cannot answer the question", async () => {
  vi.useFakeTimers();
  let resolve!: (ok: boolean) => void;
  const edits = new Promise<boolean>(done => { resolve = done; });
  const ask = vi.fn();
  const exit = vi.fn(async () => {});
  const guard = recoveryClose(edits, ask, exit, vi.fn());
  guard.request();
  await vi.advanceTimersByTimeAsync(1999);
  expect(ask).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(ask).toHaveBeenCalledOnce();
  resolve(true);
  guard.request();
  await vi.runAllTimersAsync();
  expect(settlePattern).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();
  guard.quit();
  guard.quit();
  expect(exit).toHaveBeenCalledOnce();
  guard.stop();
});

it("Reload cancels the last page's pending close check", async () => {
  const ask = vi.fn();
  const exit = vi.fn(async () => {});
  const guard = recoveryClose(Promise.resolve(true), ask, exit, vi.fn());
  guard.request();
  guard.stop();
  guard.request();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(ask).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();
  expect(isProjectTransitioning()).toBe(false);
});
