import { afterEach, expect, it, vi } from "vitest";
import { finishAdjustments } from "../../project/pending";
import { DEAD_GESTURE } from "../paramGestures";
import { WheelAdjustment } from "./wheelAdjustment";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup(alive = () => true) {
  vi.useFakeTimers();
  const wheel = new WheelAdjustment();
  const commit = vi.fn();
  const cancel = vi.fn();
  const input = vi.fn(() => true);
  const begin = () => ({ alive, input, commit, cancel });
  const turn = () => wheel.input({ min: 0, max: 40, default: 10, curve: "lin", stepped: false }, 10, -100, false, begin);
  return { wheel, turn, commit, cancel };
}

it("stores the accumulated turn exactly 300 ms after the last movement", () => {
  const { turn, commit } = setup();
  turn();
  vi.advanceTimersByTime(210);
  turn();
  vi.advanceTimersByTime(299);
  expect(commit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(commit.mock.calls).toEqual([[expect.closeTo(12, 10)]]);
});

it("settling a turn stores it once and a later cancelled turn never reaches the project", () => {
  const { wheel, turn, commit, cancel } = setup();
  turn();
  finishAdjustments();
  expect(commit.mock.calls).toEqual([[11]]);
  turn();
  wheel.cancel();
  finishAdjustments();
  vi.advanceTimersByTime(500);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("turning beyond the upper limit never begins a gesture", () => {
  const wheel = new WheelAdjustment();
  const begin = vi.fn(() => DEAD_GESTURE);
  wheel.input({ min: 0, max: 40, default: 10, curve: "lin", stepped: false }, 40, -100, false, begin);
  expect(begin).not.toHaveBeenCalled();
});

it("lets Escape pass through after the editor ends a wheel turn", () => {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  let active = true;
  const { turn, cancel, commit } = setup(() => active);
  turn();
  active = false;
  const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  const stop = vi.spyOn(escape, "stopPropagation");
  target.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});
