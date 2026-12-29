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

test("progress cannot remove a result or replace its Undo", () => {
  const line = soundNotices();
  const added = { text: "first", token: "1" };
  const hint = { text: "loading", pending: true };
  line.show(added);
  line.show(hint);
  line.hide(hint);
  expect(line.snapshot()).toBe(added);
  line.show({ text: "next", token: "2" });
  expect(line.snapshot()).toEqual({ text: "next", token: "2" });
});

test("only the newest visible refusal follows a subsequent success", () => {
  const line = soundNotices();
  line.show({ text: "one", refusal: "one" });
  line.show({ text: "two", refusal: "two" });
  line.show({ text: "new", token: "3" });
  expect(line.snapshot()).toEqual({ text: "new two", refusal: "two", token: "3" });
  line.hide(line.snapshot()!);
  line.show({ text: "later" });
  expect(line.snapshot()).toEqual({ text: "later" });
});

test("a suspended timer charges at most one tick on resume", () => {
  vi.useFakeTimers();
  let time = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => time);
  const expire = vi.fn();
  const stop = noticeLifetime(() => true, expire);
  try {
    time = 20_000;
    vi.advanceTimersByTime(100);
    for (let i = 0; i < 48; i++) { time += 100; vi.advanceTimersByTime(100); }
    expect(expire).not.toHaveBeenCalled();
    time += 100;
    vi.advanceTimersByTime(100);
    expect(expire).toHaveBeenCalledTimes(1);
  } finally { stop(); clock.mockRestore(); }
});

test("a slow hint appears when the previous result expires only if still pending", () => {
  const line = soundNotices();
  const added = { text: "first", token: "1" };
  const hint = { text: "loading", pending: true };
  line.show(added);
  line.show(hint);
  line.hide(added);
  expect(line.snapshot()).toBe(hint);
  line.hide(hint);
  expect(line.snapshot()).toBeNull();
});
