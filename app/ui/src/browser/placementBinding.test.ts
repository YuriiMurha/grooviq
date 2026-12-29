import { expect, test, vi } from "vitest";
import { ProjectCommandQueue, TransitionWork } from "../project/pending";
import { acceptedClipIds, clipPosition, publishInOrder, waitForDialog } from "./placementBinding";

function fixture() {
  const queue = new ProjectCommandQueue();
  const work = new TransitionWork();
  const valid = vi.fn(() => true);
  const allowed = vi.fn(() => true);
  const run = (edit: () => Promise<void>) => publishInOrder(job => queue.enqueue(job), work, valid, allowed, edit);
  return { queue, work, valid, allowed, run };
}

test("a known refusal reaches the browser once and leaves the next edit free", async () => {
  const { queue, work, run } = fixture();
  const refusal = { kind: "patternFull" };
  await expect(run(async () => { throw refusal; })).rejects.toBe(refusal);
  expect(await queue.flush()).toBe(true);
  expect(await work.settle()).toBe(true);
  const next = vi.fn(async () => {});
  await run(next);
  expect(next).toHaveBeenCalledTimes(1);
});

test("a transition starting before the queue turn prevents the send", async () => {
  const { allowed, run } = fixture();
  const edit = vi.fn(async () => {});
  const turn = run(edit);
  allowed.mockReturnValue(false);
  await expect(turn).rejects.toBe("unsettled");
  expect(edit).not.toHaveBeenCalled();
});

test("settlement waits for a sent edit even when the editor closes", async () => {
  const { work, valid, run } = fixture();
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  const edit = run(() => promise);
  await Promise.resolve();
  expect(work.unsettled()).toBe(true);
  valid.mockReturnValue(false);
  const done = work.settle();
  resolve();
  await edit;
  expect(await done).toBe(true);
  expect(work.unsettled()).toBe(false);
});

test("a clip position uses the visible track order and the project meter", () => {
  const tracks = [{ id: 8 }, { id: 2 }];
  const meter = { beats: 6, unit: 8 };
  expect(clipPosition(3360, 2, tracks, meter)).toEqual({ track: 2, bar: 2, beat: 2 });
  expect(clipPosition(0, 1, tracks, meter)).toEqual({ track: null, bar: 1, beat: 1 });
});

test("a dialog releases only a ready sound from the same project", async () => {
  vi.useFakeTimers();
  try {
    let available = false;
    let valid = true;
    const ready = vi.fn(() => available);
    const wait = () => waitForDialog(ready, () => valid, performance.now() + 30_000);
    const done = vi.fn();
    const held = wait().then(done);
    await vi.advanceTimersByTimeAsync(80);
    expect(done).not.toHaveBeenCalled();
    available = true;
    await vi.advanceTimersByTimeAsync(40);
    await held;
    expect(done).toHaveBeenCalledTimes(1);
    available = false;
    const replaced = expect(wait()).rejects.toBe("cancelled");
    valid = false;
    available = true;
    await vi.advanceTimersByTimeAsync(40);
    await replaced;
  } finally { vi.useRealTimers(); }
});

test("a picker that outlives the ticket reports that the sound was not added", async () => {
  vi.useFakeTimers();
  try {
    const held = expect(waitForDialog(() => false, () => true, performance.now() + 30_000)).rejects.toBe("notAdded");
    await vi.advanceTimersByTimeAsync(30_000);
    await held;
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

test("a partial or superseded list cannot establish which clip the browser added", () => {
  const current = { generation: 1, revision: 3 };
  const page = { ...current, total: 1, clips: [{ id: 8 }] };
  expect(acceptedClipIds(page, current, 1)).toEqual([8]);
  expect(acceptedClipIds(page, current, 2)).toBeNull();
  expect(acceptedClipIds({ ...page, revision: 2 }, current, 1)).toBeNull();
  expect(acceptedClipIds({ ...page, total: 2 }, current, 1)).toBeNull();
  expect(acceptedClipIds(null, current, 1)).toBeNull();
});
