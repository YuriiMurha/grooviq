import { afterEach, expect, it, vi } from "vitest";
import { getEventListeners } from "node:events";
import { beginProjectTransition, finishAdjustments, registerGestureCancellation } from "./pending";
import { KeyAdjustment } from "./keyAdjustment";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function press(alive = () => true) {
  const keys = new KeyAdjustment();
  const commit = vi.fn();
  const cancel = vi.fn();
  const input = vi.fn(() => true);
  const begin = () => ({ alive, input, commit, cancel });
  const up = (repeat: boolean, value = 10) => keys.input("ArrowUp", repeat, keys.current("ArrowUp", value) + 1, begin);
  return { keys, commit, cancel, input, up };
}

it("a long initial delay, repeated nudges and a key release make one change", () => {
  vi.useFakeTimers();
  const { keys, up, commit } = press();
  up(false);
  vi.advanceTimersByTime(850);
  for (let i = 0; i < 10; i++) { up(true); vi.advanceTimersByTime(70); }
  keys.release("Shift");
  expect(commit).not.toHaveBeenCalled();
  keys.release("ArrowUp");
  vi.advanceTimersByTime(500);
  expect(commit.mock.calls).toEqual([[21]]);
});

it("a pause settles repeats, with no second commit on release", () => {
  vi.useFakeTimers();
  const { keys, up, commit } = press();
  up(false);
  up(true);
  vi.advanceTimersByTime(299);
  expect(commit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(commit.mock.calls).toEqual([[12]]);
  keys.release("ArrowUp");
  expect(commit.mock.calls).toEqual([[12]]);
});

it("a pause can start its own transition without losing the held key, but another transition ends it", () => {
  vi.useFakeTimers();
  const { keys, up, commit } = press();
  const unregister = registerGestureCancellation(keys.cancel);
  commit.mockImplementation(() => beginProjectTransition()());
  try {
    up(false);
    up(true);
    vi.advanceTimersByTime(400);
    up(true, 12);
    vi.advanceTimersByTime(400);
    beginProjectTransition()();
    up(true, 13);
    keys.release("ArrowUp");
    expect(commit.mock.calls).toEqual([[12], [13]]);
  } finally {
    unregister();
    keys.cancel();
  }
});

it("late repeats cannot reopen a cancelled adjustment, and separate taps stay separate", () => {
  vi.useFakeTimers();
  const { keys, up, commit, input, cancel } = press();
  up(false);
  up(true);
  keys.cancel();
  up(true);
  vi.advanceTimersByTime(500);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(input).toHaveBeenCalledTimes(2);
  expect(commit).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) { up(false); keys.release("ArrowUp"); }
  expect(commit).toHaveBeenCalledTimes(2);
});

it("keeps moving at a 400 ms repeat interval until release", () => {
  vi.useFakeTimers();
  const { keys, up, commit } = press();
  up(false);
  for (let i = 0; i < 5; i++) {
    vi.advanceTimersByTime(400);
    up(true, 11 + i);
  }
  keys.release("ArrowUp");
  up(true, 16);
  vi.advanceTimersByTime(400);
  expect(commit.mock.calls).toEqual([[12], [13], [14], [15], [16]]);
});

it.each(["Escape", "settlement"] as const)("mutes further repeats after %s, even between slow repeats", end => {
  vi.useFakeTimers();
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  const { keys, up, input, commit } = press();
  for (const paused of [false, true]) {
    up(false);
    up(true);
    if (paused) vi.advanceTimersByTime(400);
    if (end === "Escape") {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(!paused);
    } else finishAdjustments();
    up(true, 12);
    keys.release("ArrowUp");
  }
  expect(input).toHaveBeenCalledTimes(4);
  expect(commit).toHaveBeenCalledTimes(end === "Escape" ? 1 : 2);
});

it("separates deliberate taps even if the first release went missing", () => {
  const { keys, up, commit } = press();
  up(false);
  up(false);
  keys.release("ArrowUp");
  expect(commit.mock.calls).toEqual([[11], [12]]);
});

it("after release, Escape passes through and the adjustment listeners are gone", () => {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  const { keys, up, commit, cancel } = press();
  up(false);
  target.dispatchEvent(Object.assign(new Event("keyup"), { key: "ArrowUp" }));
  expect(commit).toHaveBeenCalledTimes(1);
  const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  target.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(false);
  expect(cancel).not.toHaveBeenCalled();
  expect(getEventListeners(target, "keydown")).toHaveLength(0);
  expect(getEventListeners(target, "keyup")).toHaveLength(0);
  keys.cancel();
});

it("a gesture retired by its editor cannot restart when the repeat timer expires", () => {
  vi.useFakeTimers();
  const keys = new KeyAdjustment();
  let active = true;
  const begin = vi.fn(() => ({ alive: () => active, input: () => true, commit: vi.fn(), cancel: vi.fn() }));
  keys.input("ArrowUp", false, 11, begin);
  keys.input("ArrowUp", true, 12, begin);
  active = false;
  vi.advanceTimersByTime(400);
  keys.input("ArrowUp", true, 13, begin);
  keys.release("ArrowUp");
  expect(begin).toHaveBeenCalledTimes(1);
});

it("lets Escape pass through after the editor ends a key press", () => {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  let active = true;
  const { up, cancel, commit } = press(() => active);
  up(false);
  active = false;
  const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  const stop = vi.spyOn(escape, "stopPropagation");
  target.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});
