import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { errorText } from "../../api/project";
import type { SamplerRequest, SamplerReply } from "../../api/sampler";
import { SlicePreview } from "./slicePreview";

const request = { kind: "preview", target: { channel: 1, stamp: "source" }, sound: { kind: "edited" }, repeat: false } as const;
const token = "9007199254740993";
const reply = (token: string, position: number | null = 0): SamplerReply => ({ state: null, result: { kind: "preview", token, position } });
function deferred() {
  let finish!: (value: SamplerReply) => void;
  const waiting = new Promise<SamplerReply>(resolve => { finish = resolve; });
  return { waiting, finish };
}

function fixture() {
  const calls: SamplerRequest[] = [];
  const send = vi.fn(async (r: SamplerRequest): Promise<SamplerReply> => {
    calls.push(r);
    return r.kind === "preview" ? reply(token) : reply("token" in r ? r.token : token, null);
  });
  const position = vi.fn(), end = vi.fn();
  const slot = new SlicePreview(send, errorText);
  return { slot, send, calls, position, end, play: () => slot.start(request, position, end) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("cancels a pending Sounds audition before it can take over", async () => {
  const q = fixture();
  const stop = vi.fn();
  const disconnect = q.slot.connect({ playing: false, stop, subscribe: () => () => {} });
  q.play();
  await vi.advanceTimersByTimeAsync(0);
  expect(stop).toHaveBeenCalledOnce();
  disconnect();
  expect(q.calls.at(-1)).toEqual({ kind: "stop", token });
});

it.each(["stop", "close"])("releases a successful reply arriving after %s, with no pending reads", async why => {
  const q = fixture(), late = deferred();
  q.send.mockReturnValueOnce(late.waiting);
  const close = q.play();
  await vi.advanceTimersByTimeAsync(0);
  expect(q.send).toHaveBeenCalledOnce();
  if (why === "stop") q.slot.stop();
  else close();
  late.finish(reply(token));
  await vi.advanceTimersByTimeAsync(200);
  expect(q.calls).toEqual([{ kind: "stop", token }]);
  expect(q.position).not.toHaveBeenCalled();
  expect(q.end).toHaveBeenCalledOnce();
});

it("serializes windows, skips a superseded start and ignores old release handles", async () => {
  const q = fixture(), late = deferred();
  q.send.mockReturnValueOnce(late.waiting);
  const first = q.play();
  await vi.advanceTimersByTimeAsync(0);
  const middle = q.play();
  const newest = q.play();
  await vi.advanceTimersByTimeAsync(1);
  expect(q.send).toHaveBeenCalledOnce();
  late.finish(reply("old"));
  await vi.advanceTimersByTimeAsync(1);
  expect(q.calls).toEqual([{ kind: "stop", token: "old" }, request]);
  first();
  middle();
  expect(q.position).toHaveBeenCalledExactlyOnceWith(0);
  expect(q.end).toHaveBeenCalledTimes(2);
  newest();
  expect(q.calls.at(-1)).toEqual({ kind: "stop", token });
});

it("allows only one status read in flight and never revives a retired pass", async () => {
  const q = fixture(), old = deferred();
  const close = q.play();
  await vi.advanceTimersByTimeAsync(0);
  q.send.mockReturnValueOnce(old.waiting);
  await vi.advanceTimersByTimeAsync(400);
  expect(q.send).toHaveBeenCalledTimes(2);
  close();
  const next = q.play();
  await vi.advanceTimersByTimeAsync(100);
  expect(q.send).toHaveBeenCalledTimes(4);
  old.finish(reply(token, 0.9));
  await vi.advanceTimersByTimeAsync(100);
  expect(q.position.mock.calls).toEqual([[0], [0]]);
  expect(q.end).toHaveBeenCalledTimes(2);
  next();
  expect(q.calls.filter(r => r.kind === "stop")).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("ends once with the native reason and can start again after a failure", async () => {
  const q = fixture();
  q.send.mockResolvedValueOnce({ state: null, result: { kind: "refused", message: "Output unavailable" } });
  q.play();
  await vi.advanceTimersByTimeAsync(10);
  expect(q.end).toHaveBeenCalledExactlyOnceWith("Output unavailable");
  q.send.mockRejectedValueOnce(new Error("Disconnected"));
  q.play();
  await vi.advanceTimersByTimeAsync(10);
  expect(q.end).toHaveBeenLastCalledWith("Disconnected");
  q.play();
  await vi.advanceTimersByTimeAsync(100);
  expect(q.position).toHaveBeenCalledExactlyOnceWith(0);
  expect(q.end).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("a late refusal cannot surface in the window that replaced the request", async () => {
  const q = fixture(), late = deferred();
  q.send.mockReturnValueOnce(late.waiting);
  q.play();
  await vi.advanceTimersByTimeAsync(0);
  const stop = q.play();
  late.finish({ state: null, result: { kind: "refused", message: "Old" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(q.end).toHaveBeenCalledOnce();
  expect(q.end).not.toHaveBeenCalledWith("Old");
  stop();
});
