import { expect, it, vi } from "vitest";
import type { ProjectView } from "../api/project";
import { hasPendingInput, registerAdjustment, trackPendingInput } from "../project/pending";
import { echoesView, UndoLine, type UndoAction } from "./undoLine";

const view = { generation: 1, pattern: { id: 1 }, patternRevision: 1, notesRevision: 8 } as ProjectView;
const action = (token: string): UndoAction => ({ token, pattern: 1, action: "Move", destination: "Move" });

it("keeps a late old-project result and a late failure out of the newest publication", async () => {
  const reads = Array.from({ length: 3 }, () => {
    let resolve!: (head: UndoAction) => void, reject!: (e: Error) => void;
    const promise = new Promise<UndoAction>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  });
  let index = 0;
  const line = new UndoLine(() => reads[index++].promise);
  line.publish(view);
  line.publish(null);
  line.publish({ ...view, generation: 2 });
  line.publish({ ...view, generation: 2, bpm: 105 });
  reads[2].resolve(action("current"));
  await Promise.resolve();
  reads[0].resolve(action("old"));
  reads[1].reject(new Error("lost reply"));
  await Promise.resolve();
  expect(line.snapshot()).toEqual(action("current"));
});

it("invalidates even a delayed head while recording and reads once on disarm", async () => {
  const read = vi.fn(async () => action("take"));
  const line = new UndoLine(read);
  line.publish(view);
  line.publish({ ...view, recording: true });
  await Promise.resolve();
  expect(line.snapshot()).toBe("recording");
  expect(read).toHaveBeenCalledTimes(1);
  line.publish(view);
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(2);
  expect(line.snapshot()).toEqual(action("take"));
});

it("keeps queued mutations covered through the last response, even with no note revision change", async () => {
  const line = new UndoLine(async current => action(String(current.bpm)));
  const first = line.begin(), second = line.begin();
  line.publish({ ...view, bpm: 90 });
  first();
  await Promise.resolve();
  expect(line.snapshot()).toBe("adjusting");
  line.publish({ ...view, bpm: 110 });
  second();
  await Promise.resolve();
  expect(line.snapshot()).toEqual(action("110"));
});

it("distinguishes an echoed pattern read from a new pattern or new notes", () => {
  expect(echoesView(view, { ...view })).toBe(true);
  for (const change of [{ generation: 2 }, { notesRevision: 9 }, { patternRevision: 2 },
    { pattern: { ...view.pattern, id: 2 } }, { recording: true }, { projectCanRedo: true }]) {
    expect(echoesView(view, { ...view, ...change })).toBe(false);
  }
});

it("one finished gesture cannot release an independent pending roll edit", () => {
  const roll = {};
  const finish = registerAdjustment(() => {}, () => false);
  trackPendingInput(roll, true);
  finish();
  expect(hasPendingInput()).toBe(true);
  trackPendingInput(roll, false);
  expect(hasPendingInput()).toBe(false);
});

it("a late take keeps its earlier target hidden until a new checked observation", async () => {
  const read = vi.fn(async () => action("settled"));
  const line = new UndoLine(read);
  line.publish({ ...view, recording: true });
  line.publish(line.withoutHead(view));
  expect(line.snapshot()).toBeNull();
  expect(read).not.toHaveBeenCalled();
  line.publish(view);
  await Promise.resolve();
  expect(line.snapshot()).toEqual(action("settled"));
});

it("a failed observation cannot leave the previous action active", async () => {
  const read = vi.fn(async () => action("old"));
  const line = new UndoLine(read);
  line.publish(view);
  await Promise.resolve();
  expect(line.snapshot()).toEqual(action("old"));
  read.mockRejectedValueOnce(new Error("offline"));
  line.publish(view);
  expect(line.snapshot()).toBe("reading");
  await Promise.resolve();
  expect(line.snapshot()).toBe("unavailable");
});

it("reads again on failure even when an intervening publication installed another target", async () => {
  const read = vi.fn(async () => action("intervening"));
  const line = new UndoLine(read);
  const lost = line.begin();
  line.publish(view);
  await Promise.resolve();
  read.mockResolvedValueOnce(action("current"));
  lost(view);
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(2);
  expect(line.snapshot()).toEqual(action("current"));
});
