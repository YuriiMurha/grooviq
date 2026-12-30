import { expect, test, vi } from "vitest";
import { setRollHistory, trackDrags } from "../project/noteHistory";
import { CommitQueue } from "../roll/commitQueue";
import { NoteStore } from "../roll/noteStore";
import { ProjectCommandQueue, settleProjectEdits, TransitionWork } from "../project/pending";
import { acceptedClipIds, clipPosition, publishInOrder, waitForDialog } from "./placementBinding";

function fixture() {
  const queue = new ProjectCommandQueue();
  const work = new TransitionWork();
  const valid = vi.fn(() => true);
  const allowed = vi.fn(() => true);
  const run = (edit: () => Promise<void>) => publishInOrder(job => queue.enqueue(job), work, valid, allowed, edit, performance.now() + 30_000);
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
  await expect(turn).resolves.toBe("deferred");
  expect(edit).not.toHaveBeenCalled();
});

test("settlement waits for a sent edit even when its origin becomes stale", async () => {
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

test.each(["applied", "refused"])("a roll closed after send waits for the project answer (%s)", async answer => {
  const { work, run } = fixture();
  const roll = new CommitQueue(new NoteStore(), { notesEdit: vi.fn(), patternNotes: vi.fn() });
  const close = setRollHistory(roll);
  let reply!: () => void;
  const gate = new Promise<void>(resolve => { reply = resolve; });
  const refusal = { kind: "patternChanged" };
  const send = vi.fn(async () => {
    await gate;
    if (answer === "refused") throw refusal;
  });
  const completed = vi.fn();
  const result = run(send).then(() => completed("applied"), error => completed("refused", error));
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(work.unsettled()).toBe(true);
    close();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(completed).not.toHaveBeenCalled();
    const settled = work.settle();
    reply();
    await result;
    if (answer === "refused") expect(completed).toHaveBeenCalledExactlyOnceWith("refused", refusal);
    else expect(completed).toHaveBeenCalledExactlyOnceWith("applied");
    expect(await settled).toBe(true);
    expect(work.unsettled()).toBe(false);
    expect(await settleProjectEdits()).toBe(true);
  } finally { close(); reply(); await roll.flush(); }
});

test("closing the roll during the clip check defers the send without a failed edit", async () => {
  const { queue, work, valid, allowed } = fixture();
  const roll = new CommitQueue(new NoteStore(), { notesEdit: vi.fn(), patternNotes: vi.fn() });
  const close = setRollHistory(roll);
  const send = vi.fn(async () => {});
  try {
    const turn = publishInOrder(job => queue.enqueue(job), work, valid, allowed, send,
      performance.now() + 30_000, async () => close());
    await expect(turn).resolves.toBe("deferred");
    expect(send).not.toHaveBeenCalled();
    expect(await settleProjectEdits()).toBe(true);
  } finally { close(); await roll.flush(); }
});

test("a clip position uses the project meter", () => {
  const meter = { beats: 6, unit: 8 };
  expect(clipPosition(3360, meter)).toEqual({ bar: 2, beat: 2 });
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

test("a held pointer keeps the prepared sound out of both queues until release", async () => {
  vi.useFakeTimers();
  const win = new EventTarget();
  const untrack = trackDrags(win);
  try {
    win.dispatchEvent(new Event("pointerdown"));
    const admitted = vi.fn();
    const waiting = waitForDialog(() => true, () => true, performance.now() + 30_000).then(admitted);
    await vi.advanceTimersByTimeAsync(400);
    expect(admitted).not.toHaveBeenCalled();
    win.dispatchEvent(new Event("pointerup"));
    await vi.advanceTimersByTimeAsync(40);
    await waiting;
    expect(admitted).toHaveBeenCalledTimes(1);
  } finally { untrack(); vi.useRealTimers(); }
});

test("a dialog opening during the clip revision read defers an unsent edit", async () => {
  const { queue, work, valid, allowed } = fixture();
  const send = vi.fn(async () => {});
  const before = async () => { allowed.mockReturnValue(false); };
  const turn = publishInOrder(job => queue.enqueue(job), work, valid, allowed, send, performance.now() + 30_000, before);
  await expect(turn).resolves.toBe("deferred");
  expect(send).not.toHaveBeenCalled();
  expect(await queue.flush()).toBe(true);
});

test("a ticket expiring in the queue cannot send or block the next project edit", async () => {
  const { queue, work, valid, allowed } = fixture();
  const send = vi.fn(async () => {});
  await expect(publishInOrder(job => queue.enqueue(job), work, valid, allowed, send, 0)).rejects.toBe("notAdded");
  expect(send).not.toHaveBeenCalled();
  expect(await queue.flush()).toBe(true);
});

for (const reason of ["priorFailure", "detached", "stale"] as const) {
  test("a roll barrier reporting " + reason + " before send defers the same valid ticket", async () => {
    const { run } = fixture();
    const close = setRollHistory({ run: vi.fn(), barrier: async () => ({ status: "cancelled", reason }) });
    const send = vi.fn(async () => {});
    try {
      await expect(run(send)).resolves.toBe("deferred");
      expect(send).not.toHaveBeenCalled();
    } finally { close(); }
  });
}

test("a pointer held on entry to the roll barrier defers without sending", async () => {
  const { run } = fixture();
  const win = new EventTarget();
  const untrack = trackDrags(win);
  const send = vi.fn(async () => {});
  try {
    win.dispatchEvent(new Event("pointerdown"));
    await expect(run(send)).resolves.toBe("deferred");
    expect(send).not.toHaveBeenCalled();
  } finally { untrack(); }
});

test.each([false, true])("a drag starting during the placement check prevents sending (roll open: %s)", async open => {
  const { queue, work, valid, allowed } = fixture();
  const win = new EventTarget();
  const off = trackDrags(win);
  const roll = new CommitQueue(new NoteStore(), { notesEdit: vi.fn(), patternNotes: vi.fn() });
  const close = open ? setRollHistory(roll) : undefined;
  const send = vi.fn(async () => {});
  try {
    const result = await publishInOrder(job => queue.enqueue(job), work, valid, allowed, send,
      performance.now() + 30_000, async () => { win.dispatchEvent(new Event("pointerdown")); });
    expect(result).toBe("deferred");
    expect(send).not.toHaveBeenCalled();
    expect(await roll.flush()).toBe(true);
  } finally { close?.(); off(); await roll.flush(); }
});
