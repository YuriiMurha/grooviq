import { afterEach, expect, it, vi } from "vitest";
import { KeyAdjustment } from "./keyAdjustment";

afterEach(() => vi.useRealTimers());

function press() {
  const keys = new KeyAdjustment();
  const commit = vi.fn();
  const cancel = vi.fn();
  const input = vi.fn(() => true);
  const begin = () => ({ alive: () => true, input, commit, cancel });
  const up = (repeat: boolean) => keys.input("ArrowUp", repeat, keys.current("ArrowUp", 10) + 1, begin);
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
