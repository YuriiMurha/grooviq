import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishPlaybackStart, subscribePixelRatioChange, subscribePlaybackStart } from "./signals";

const makeHost = () => Object.assign(new EventTarget(), {
  devicePixelRatio: 1,
  matchMedia: vi.fn<(query: string) => EventTarget>(() => new EventTarget()),
});

let host: ReturnType<typeof makeHost>;
let cleanups: (() => void)[];

function subscribe(changed: (ratio: number) => void) {
  const stop = subscribePixelRatioChange(changed);
  cleanups.push(stop);
  return stop;
}

beforeEach(() => {
  cleanups = [];
  host = makeHost();
  vi.stubGlobal("window", host);
  vi.useFakeTimers();
});

afterEach(() => {
  cleanups.forEach((stop) => stop());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("re-arms the resolution query at each new DPR and detects window resizes", () => {
  const changed = vi.fn();
  subscribe(changed);
  expect(host.matchMedia.mock.calls).toEqual([["(resolution: 1dppx)"]]);
  expect(changed.mock.calls).toEqual([[1]]);

  const first = host.matchMedia.mock.results[0].value;
  host.devicePixelRatio = 2;
  first.dispatchEvent(new Event("change"));
  expect(changed.mock.calls).toEqual([[1], [2]]);
  expect(host.matchMedia.mock.calls.at(-1)).toEqual(["(resolution: 2dppx)"]);

  const second = host.matchMedia.mock.results[1].value;
  host.devicePixelRatio = 1.5;
  first.dispatchEvent(new Event("change"));
  expect(changed).toHaveBeenCalledTimes(2);
  second.dispatchEvent(new Event("change"));
  expect(changed.mock.calls).toEqual([[1], [2], [1.5]]);

  host.devicePixelRatio = 1;
  host.dispatchEvent(new Event("resize"));
  expect(changed.mock.calls).toEqual([[1], [2], [1.5], [1]]);
});

it("shares the query, resize listener and 500 ms fallback until the last unsubscribe", () => {
  const add = vi.spyOn(host, "addEventListener");
  const remove = vi.spyOn(host, "removeEventListener");
  expect(vi.getTimerCount()).toBe(0);
  expect(host.matchMedia).not.toHaveBeenCalled();
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = subscribe(first);
  const stopSecond = subscribe(second);
  expect(first.mock.calls).toEqual([[1]]);
  expect(second.mock.calls).toEqual([[1]]);
  expect(vi.getTimerCount()).toBe(1);
  expect(host.matchMedia.mock.calls).toEqual([["(resolution: 1dppx)"]]);
  expect(add).toHaveBeenCalledExactlyOnceWith("resize", expect.any(Function));

  host.devicePixelRatio = 2;
  vi.advanceTimersByTime(499);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(first.mock.calls).toEqual([[1], [2]]);
  expect(second.mock.calls).toEqual([[1], [2]]);
  expect(host.matchMedia.mock.calls).toEqual([["(resolution: 1dppx)"], ["(resolution: 2dppx)"]]);

  stopFirst();
  stopFirst();
  expect(remove).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(1);
  host.devicePixelRatio = 3;
  vi.advanceTimersByTime(1000);
  expect(first).toHaveBeenCalledTimes(2);
  expect(second.mock.calls).toEqual([[1], [2], [3]]);

  const finalQuery = host.matchMedia.mock.results.at(-1)?.value;
  stopSecond();
  expect(vi.getTimerCount()).toBe(0);
  expect(remove.mock.calls).toEqual(add.mock.calls);
  host.devicePixelRatio = 1.5;
  finalQuery?.dispatchEvent(new Event("change"));
  host.dispatchEvent(new Event("resize"));
  vi.advanceTimersByTime(1000);
  expect(host.matchMedia).toHaveBeenCalledTimes(3);
  expect(second).toHaveBeenCalledTimes(3);

  const restarted = vi.fn();
  subscribe(restarted);
  expect(restarted.mock.calls).toEqual([[1.5]]);
  expect(host.matchMedia.mock.calls.at(-1)).toEqual(["(resolution: 1.5dppx)"]);
  expect(vi.getTimerCount()).toBe(1);
});

it("immediately reports the current ratio to a subscriber that joins before the next check", () => {
  const first = vi.fn();
  const second = vi.fn();
  subscribe(first);
  host.devicePixelRatio = 2;
  subscribe(second);
  expect(second.mock.calls).toEqual([[2]]);
  vi.advanceTimersByTime(500);
  expect(first.mock.calls).toEqual([[1], [2]]);
  expect(second.mock.calls).toEqual([[2]]);
});

it("keeps duplicate DPR subscriptions independent through unsubscribe", () => {
  const changed = vi.fn();
  const stopFirst = subscribe(changed);
  const stopSecond = subscribe(changed);
  changed.mockClear();

  host.devicePixelRatio = 2;
  host.dispatchEvent(new Event("resize"));
  expect(changed.mock.calls).toEqual([[2], [2]]);

  stopFirst();
  host.devicePixelRatio = 3;
  host.dispatchEvent(new Event("resize"));
  expect(changed.mock.calls).toEqual([[2], [2], [3]]);

  stopSecond();
  host.devicePixelRatio = 1;
  host.dispatchEvent(new Event("resize"));
  expect(changed.mock.calls).toEqual([[2], [2], [3]]);
});

it("keeps duplicate playback start subscriptions independent through unsubscribe", () => {
  const started = vi.fn();
  const stopFirst = subscribePlaybackStart(started);
  const stopSecond = subscribePlaybackStart(started);
  cleanups.push(stopFirst, stopSecond);

  publishPlaybackStart();
  expect(started).toHaveBeenCalledTimes(2);

  stopFirst();
  publishPlaybackStart();
  expect(started).toHaveBeenCalledTimes(3);

  stopSecond();
  publishPlaybackStart();
  expect(started).toHaveBeenCalledTimes(3);
});
