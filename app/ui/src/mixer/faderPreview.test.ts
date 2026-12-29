import { expect, it } from "vitest";
import { FaderPreview } from "./faderPreview";
import { ProjectCommandQueue } from "../project/pending";

function setup() {
  let frame: (() => void) | undefined;
  let unblock!: () => void;
  const held = new Promise<void>(resolve => { unblock = resolve; });
  const calls: string[] = [];
  const preview = new FaderPreview(async ({ track, field }, value) => {
    calls.push(`${track} ${field} ${value}`);
    if (track === 0 && value === -3) await held;
  }, run => { frame = run; return 1; }, () => { frame = undefined; });
  return { preview, calls, unblock, tick: () => { const run = frame; frame = undefined; run?.(); } };
}

const level = { generation: 1, track: 0, field: "level" } as const;
const pan = { ...level, field: "pan" } as const;

it("serializes both fields per strip and drops a queued move on cancel", async () => {
  const { preview, calls, unblock, tick } = setup();
  preview.move(level, -6);
  preview.move(level, -3);
  tick();
  preview.move(level, -9);
  preview.move(pan, 0.4);
  preview.move({ ...pan, track: 2 }, -1);
  tick();
  preview.move(pan, 0.9);
  const cancel = preview.cancel(level);
  expect(calls).toEqual(["0 level -3", "2 pan -1"]);
  unblock();
  await cancel;
  expect(calls).toEqual(["0 level -3", "2 pan -1", "0 pan 0.9", "0 level null"]);
});

it("reserves release before Save and Mute while the last move is still in flight", async () => {
  const { preview, calls, unblock, tick } = setup();
  const queue = new ProjectCommandQueue();
  preview.move(level, -3);
  tick();
  preview.move(level, -9);
  void preview.release(level, -9, release => queue.enqueue(async () => {
    await release.before;
    calls.push("release");
    release.answered = true;
    return true;
  }));
  void queue.enqueue(async () => { calls.push("save"); });
  void queue.enqueue(async () => { calls.push("mute"); });
  tick();
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toEqual(["0 level -3"]);
  unblock();
  await queue.flush();
  expect(calls).toEqual(["0 level -3", "0 level -9", "release", "save", "mute"]);
});
