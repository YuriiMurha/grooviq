import { expect, it } from "vitest";
import { observeExitInput } from "./exitInput";
import { ProjectCommandQueue, registerProjectDraft, trackPendingInput } from "./pending";

it("holds a clean session continuously from preview through queued writes, ignoring reads, dirty edits and retired drafts", async () => {
  const queue = new ProjectCommandQueue();
  const view = { generation: 1, dirty: false };
  const sent: [number, boolean][] = [];
  const observer = observeExitInput(queue, () => view, (generation, pending) => sent.push([generation, pending]));
  const gesture = {};
  let draft = false;
  const off = registerProjectDraft(() => {}, () => draft);
  try {
    let release!: () => void;
    const read = queue.enqueue(() => new Promise<void>(resolve => { release = resolve; }), false);
    await Promise.resolve();
    expect(sent).toEqual([]);
    trackPendingInput(gesture, true);
    expect(sent).toEqual([[1, true]]);
    trackPendingInput(gesture, false);
    const first = queue.enqueue(async () => {});
    const second = queue.enqueue(async () => { throw new Error("refused"); });
    await Promise.resolve();
    expect(sent).toEqual([[1, true]]);
    release();
    await read;
    await first;
    expect(sent).toEqual([[1, true]]);
    await expect(second).rejects.toThrow("refused");
    expect(sent).toEqual([[1, true], [1, false]]);

    view.dirty = true;
    draft = true;
    observer.refresh();
    expect(sent).toHaveLength(2);
    view.dirty = false;
    observer.refresh();
    observer.refresh();
    expect(sent.at(-1)).toEqual([1, true]);
    draft = false;
    observer.refresh();
    view.generation++;
    observer.refresh();
    await Promise.resolve();
    expect(sent).toHaveLength(3);
    const edit = queue.enqueue(async () => {});
    expect(sent.at(-1)).toEqual([2, true]);
    await edit;
    await Promise.resolve();
    expect(sent.at(-1)).toEqual([2, false]);
  } finally {
    off();
    observer.stop();
    trackPendingInput(gesture, false);
  }
});
