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

const bell = { id: "1", root: 1, name: "Bell" };
const rim = { id: "2", root: 1, name: "Rim" };
const refusal = { kind: "refused" as const, text: "timeout", sound: bell };
const added = { kind: "added" as const, text: "done", sound: bell, token: "1" };

test("finishing an old progress hint cannot hide the answer or notify a retired listener", () => {
  const line = soundNotices();
  const listener = vi.fn();
  const off = line.subscribe(listener);
  const finish = line.progress("waiting");
  line.show(added);
  finish();
  expect(line.snapshot()).toBe(added);
  off();
  line.hide(added);
  expect(listener).toHaveBeenCalledTimes(2);
  expect(line.snapshot()).toBeNull();
});

test("progress cannot remove a result or replace its Undo", () => {
  const line = soundNotices();
  line.show(added);
  const finish = line.progress("loading");
  finish();
  expect(line.snapshot()).toBe(added);
  const next = { ...added, token: "2" };
  line.show(next);
  expect(line.snapshot()).toBe(next);
});

test("a successful retry of the same sound drops its refusal", () => {
  const line = soundNotices();
  line.show(refusal);
  line.show({ ...added, sound: { ...bell } });
  expect(line.snapshot()).toEqual(added);
});

test("another sound's success keeps only the newest refused name and the new token", () => {
  const line = soundNotices();
  line.show({ ...refusal, sound: { ...bell, id: "3", name: "Hat" } });
  line.show(refusal);
  line.show({ ...added, sound: rim });
  const result = line.snapshot()!;
  expect(result.text.startsWith(added.text)).toBe(true);
  expect(result.text).toContain(bell.name);
  expect(result.text).not.toContain("Hat");
  expect(result.text).not.toContain(refusal.text);
  expect(result.token).toBe(added.token);
  line.hide(result);
  line.show({ ...added, sound: rim });
  expect(line.snapshot()?.text).toBe(added.text);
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

test("a refusal over a waiting hint does not end the hint", () => {
  const line = soundNotices();
  const finish = line.progress("loading");
  const hint = line.snapshot();
  line.show(refusal);
  expect(line.snapshot()).toBe(refusal);
  line.hide(refusal);
  expect(line.snapshot()).toBe(hint);
  finish();
  expect(line.snapshot()).toBeNull();
});

test("a hint waits behind a visible refusal and can end while hidden", () => {
  const line = soundNotices();
  line.show(refusal);
  const finish = line.progress("waiting");
  expect(line.snapshot()).toBe(refusal);
  finish();
  line.hide(refusal);
  expect(line.snapshot()).toBeNull();
});

test.each(["answer", "timeout"])("a recovery hint cannot reappear after %s", outcome => {
  const line = soundNotices();
  const controller = new AbortController();
  const finish = line.progress("checking", controller.signal);
  expect(line.snapshot()?.kind).toBe("hint");
  if (outcome === "answer") finish();
  else controller.abort();
  line.show(added);
  line.hide(added);
  expect(line.snapshot()).toBeNull();
  finish();
  expect(line.snapshot()).toBeNull();
});
