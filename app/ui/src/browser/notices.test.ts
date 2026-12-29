import { afterEach, expect, test, vi } from "vitest";
import { noticeLifetime, soundNotices } from "./notices";

afterEach(() => vi.useRealTimers());

test("a notice gets five seconds in view across pauses and stops counting on teardown", () => {
  vi.useFakeTimers();
  let visible = false;
  const expire = vi.fn();
  const stop = noticeLifetime(() => visible, expire);
  vi.advanceTimersByTime(6000);
  visible = true;
  vi.advanceTimersByTime(3100);
  visible = false;
  vi.advanceTimersByTime(6000);
  visible = true;
  vi.advanceTimersByTime(1899);
  expect(expire).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expire).toHaveBeenCalledTimes(1);
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

test("finishing an old progress hint cannot hide the answer or notify a retired listener", () => {
  const line = soundNotices();
  const progress = { text: "waiting", pending: true };
  const added = { text: "done", token: "1" };
  const listener = vi.fn();
  const off = line.subscribe(listener);
  line.show(progress);
  line.show(added);
  line.hide(progress);
  expect(line.snapshot()).toBe(added);
  off();
  line.hide(added);
  expect(listener).toHaveBeenCalledTimes(2);
  expect(line.snapshot()).toBeNull();
});
