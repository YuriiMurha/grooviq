import { expect, test, vi } from "vitest";
import { ProjectCommandQueue, TransitionWork } from "../project/pending";
import { clipPosition, publishInOrder } from "./placementBinding";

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
