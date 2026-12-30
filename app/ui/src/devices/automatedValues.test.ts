import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAutomationReader, displayedParam, type AutomationCapture, type ReadAutomation } from "./automatedValues";
import { createInstrumentClock } from "./instrumentClock";

const target = { generation: 1, channel: 7, kind: "sampler" } as const;
const frame = { frames: 1024n, appliedSeekId: 0n, playing: true };
const capture = (values: Record<string, number>, fields: Partial<AutomationCapture> = {}): AutomationCapture =>
  ({ ...target, instance: "13", frames: "2048", appliedSeekId: "0", values, ...fields });
const pending = () => {
  let resolve!: (value: AutomationCapture) => void;
  const promise = new Promise<AutomationCapture>(done => { resolve = done; });
  return { promise, resolve };
};
const tick = () => vi.advanceTimersByTimeAsync(34);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("wakes only the changed knob in each surface, and returns to the accepted value", async () => {
  const host = createAutomationReader(target, createInstrumentClock());
  const a = vi.fn(), b = vi.fn(), other = vi.fn();
  const off = host.reader.subscribe("tune", a);
  host.reader.subscribe("tune", b);
  host.reader.subscribe("fine", other);
  let result = capture({ tune: 4 });
  const read = vi.fn<ReadAutomation>(async () => result);
  try {
    host.observe(frame, read);
    await tick();
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    expect(host.reader.value("tune")).toBe(4);
    expect(displayedParam(0, 4, 8)).toEqual({ value: 0, automated: true });
    expect(displayedParam(undefined, 0, 8)).toEqual({ value: 0, automated: true });
    result = capture({ tune: 4 }, { frames: "3072" });
    await tick();
    expect(a).toHaveBeenCalledOnce();
    expect(read).toHaveBeenLastCalledWith(target, "13");
    off();
    result = capture({}, { frames: "4096" });
    await tick();
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledTimes(2);
    expect(other).not.toHaveBeenCalled();
    expect(displayedParam(undefined, host.reader.value("tune"), 8)).toEqual({ value: 8, automated: false });
  } finally { host.reset(); }
});

it.each(["seek", "stop", "retire"] as const)("drops a held reply after %s", async event => {
  const host = createAutomationReader(target, createInstrumentClock());
  const held = pending(), notify = vi.fn();
  host.reader.subscribe("tune", notify);
  const read = vi.fn<ReadAutomation>(() => held.promise);
  try {
    host.observe(frame, read);
    await tick();
    expect(read).toHaveBeenCalledOnce();
    if (event === "retire") host.reset();
    else host.observe({ ...frame, playing: event !== "stop", appliedSeekId: 2n }, read);
    held.resolve(capture({ tune: 5 }));
    await held.promise;
    expect(notify).not.toHaveBeenCalled();
    expect(host.reader.value("tune")).toBeUndefined();
  } finally { host.reset(); }
});

it.each([
  { generation: 2 }, { channel: 8 }, { kind: "synth" }, { instance: "14" },
  { appliedSeekId: "7" }, { values: { root: 60.5 } }, { values: { fine: Infinity } },
  { values: { fine: 101 } }, { values: { invalid: 0 } },
] as Partial<AutomationCapture>[])("rejects a mismatched or invalid capture %o", async invalid => {
  const host = createAutomationReader(target, createInstrumentClock());
  let result = capture({ tune: 3 });
  try {
    host.observe(frame, async () => result);
    await tick();
    expect(host.reader.value("tune")).toBe(3);
    const { values, ...fields } = invalid;
    result = capture({ tune: 9, ...values }, { frames: "3072", ...fields });
    await tick();
    expect(host.reader.value("tune")).toBeUndefined();
  } finally { host.reset(); }
});

it("does not extend the expiry of a frozen clock or restore a pre-seek value", async () => {
  const host = createAutomationReader(target, createInstrumentClock());
  let result = capture({ tune: 5 });
  const read = () => Promise.resolve(result);
  try {
    host.observe(frame, read);
    await tick();
    expect(host.reader.value("tune")).toBe(5);
    await vi.advanceTimersByTimeAsync(300);
    expect(host.reader.value("tune")).toBeUndefined();
    host.observe({ ...frame, frames: 4096n, appliedSeekId: 2n }, read);
    result = capture({ tune: 10 }, { appliedSeekId: "0" });
    await tick();
    expect(host.reader.value("tune")).toBeUndefined();
    // A valid post-seek capture can precede the first matching live packet.
    result = capture({ tune: 11 }, { frames: "3072", appliedSeekId: "2" });
    await tick();
    expect(host.reader.value("tune")).toBe(11);
    host.observe(null, read);
    expect(host.reader.value("tune")).toBeUndefined();
  } finally { host.reset(); }
});

it("rejects a slow first reply before it can flash an old value", async () => {
  const host = createAutomationReader(target, createInstrumentClock());
  const held = pending(), notify = vi.fn();
  host.reader.subscribe("tune", notify);
  host.observe(frame, () => held.promise);
  await vi.advanceTimersByTimeAsync(300);
  held.resolve(capture({ tune: 4 }));
  await held.promise;
  expect(notify).not.toHaveBeenCalled();
  host.reset();
});

it("serializes scope and parameter requests, including across host switches", async () => {
  const subscribe = createInstrumentClock();
  const held = pending(), order: string[] = [];
  const scope = subscribe(async () => { order.push("scope"); await held.promise; });
  const knobs = subscribe(() => { order.push("knobs"); });
  await vi.advanceTimersByTimeAsync(150);
  expect(order).toEqual(["scope"]);
  scope();
  knobs();
  const next = subscribe(() => { order.push("next"); });
  const other = subscribe(() => { order.push("other"); });
  await tick();
  expect(order).toEqual(["scope"]);
  held.resolve(capture({}));
  await vi.advanceTimersByTimeAsync(1);
  expect(order).toEqual(["scope", "next", "other"]);
  await vi.advanceTimersByTimeAsync(31);
  expect(order).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(2);
  expect(order).toHaveLength(5);
  next();
  other();
  expect(vi.getTimerCount()).toBe(0);
});

it("hands a held sampler read to the synth without masking ownership at the stored value", async () => {
  const clock = createInstrumentClock();
  const sampler = createAutomationReader(target, clock);
  const synthTarget = { ...target, channel: 8, kind: "synth" } as const;
  const synth = createAutomationReader(synthTarget, clock);
  const held = pending();
  let next = capture({ master: 0 }, { ...synthTarget, instance: "14" });
  const read = vi.fn<ReadAutomation>(async () => next);
  try {
    sampler.observe(frame, () => held.promise);
    await tick();
    sampler.reset();
    synth.observe(frame, read);
    await tick();
    expect(read).not.toHaveBeenCalled();
    held.resolve(capture({ tune: 4 }));
    await tick();
    expect(sampler.reader.value("tune")).toBeUndefined();
    expect(synth.reader.value("master")).toBe(0);
    expect(displayedParam(-2, synth.reader.value("master"), 0)).toEqual({ value: -2, automated: true });
    expect(displayedParam(undefined, synth.reader.value("master"), 0)).toEqual({ value: 0, automated: true });
    next = { ...next, values: {}, frames: "3072" };
    await tick();
    expect(read).toHaveBeenLastCalledWith(synthTarget, "14");
    expect(synth.reader.value("master")).toBeUndefined();
    expect(displayedParam(undefined, synth.reader.value("master"), 0)).toEqual({ value: 0, automated: false });
  } finally {
    sampler.reset();
    synth.reset();
  }
});

it("keeps a value through a missing capture, expires it and acquires the replacement instance", async () => {
  const host = createAutomationReader(target, createInstrumentClock());
  let result: AutomationCapture | null = capture({ tune: 4 });
  const read = vi.fn<ReadAutomation>(async () => result);
  try {
    host.observe(frame, read);
    await tick();
    result = null;
    await vi.advanceTimersByTimeAsync(200);
    expect(host.reader.value("tune")).toBe(4);
    expect(read).toHaveBeenLastCalledWith(target, "13");
    await vi.advanceTimersByTimeAsync(40);
    expect(host.reader.value("tune")).toBeUndefined();
    result = capture({ tune: 8 }, { instance: "14", frames: "3072" });
    await tick();
    expect(read).toHaveBeenLastCalledWith(target, null);
    expect(host.reader.value("tune")).toBe(8);
    read.mockRejectedValueOnce(new Error("command failed"));
    await tick();
    expect(host.reader.value("tune")).toBeUndefined();
    // A failed command clears the display but must not pin the old instance forever.
    result = null;
    await vi.advanceTimersByTimeAsync(250);
    result = capture({ tune: 11 }, { instance: "15", frames: "4096" });
    await tick();
    expect(read).toHaveBeenLastCalledWith(target, null);
    expect(host.reader.value("tune")).toBe(11);
  } finally { host.reset(); }
});

it("ignores a torn zero seek receipt after a real one, including during a read", async () => {
  const host = createAutomationReader(target, createInstrumentClock());
  const held = pending();
  const read = vi.fn<ReadAutomation>().mockResolvedValue(capture({ tune: 9 }, { appliedSeekId: "3" }))
    .mockImplementationOnce(() => held.promise);
  try {
    host.observe({ ...frame, appliedSeekId: 3n }, read);
    await tick();
    host.observe({ ...frame, frames: 1100n }, read);
    held.resolve(capture({ tune: 4 }, { appliedSeekId: "3" }));
    await held.promise;
    expect(host.reader.value("tune")).toBe(4);
    await tick();
    expect(read).toHaveBeenLastCalledWith(target, "13");
    expect(host.reader.value("tune")).toBe(4);
    host.observe({ ...frame, frames: 1200n, appliedSeekId: 4n }, read);
    expect(host.reader.value("tune")).toBeUndefined();
  } finally { host.reset(); }
});

it("continues the same tick and future ticks after a poll throws or rejects", async () => {
  const subscribe = createInstrumentClock();
  const other = vi.fn();
  const stop = subscribe(() => { throw new Error("scope unavailable"); });
  const reject = subscribe(async () => { throw new Error("meter unavailable"); });
  const off = subscribe(other);
  try {
    await vi.advanceTimersByTimeAsync(67);
    expect(other).toHaveBeenCalledTimes(3);
  } finally { stop(); reject(); off(); }
});

it("drops a pinned reply that arrives after expiry and requests a fresh instance", async () => {
  const host = createAutomationReader(target, createInstrumentClock());
  const held = pending();
  const read = vi.fn<ReadAutomation>().mockResolvedValue(capture({ tune: 4 }));
  try {
    host.observe(frame, read);
    await vi.advanceTimersByTimeAsync(210);
    read.mockImplementationOnce(() => held.promise);
    await vi.advanceTimersByTimeAsync(45);
    expect(host.reader.value("tune")).toBeUndefined();
    held.resolve(capture({ tune: 8 }, { frames: "3072" }));
    await held.promise;
    expect(host.reader.value("tune")).toBeUndefined();
    read.mockResolvedValue(capture({ tune: 9 }, { instance: "14", frames: "4096" }));
    await tick();
    expect(read).toHaveBeenLastCalledWith(target, null);
    expect(host.reader.value("tune")).toBe(9);
  } finally { host.reset(); }
});
