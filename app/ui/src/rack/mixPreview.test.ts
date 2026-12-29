import { expect, it } from "vitest";
import { ProjectCommandQueue } from "../project/pending";
import { channel, project } from "../test/fakeEngine";
import { MixPreview, previewQueue } from "./mixPreview";

function rig() {
  const queue = new ProjectCommandQueue();
  const heard: unknown[] = [];
  let frame: (() => void) | null = null;
  let view = project([channel(7, "Kick")]);
  const errors: unknown[] = [];
  let queued = 0;
  const preview = new MixPreview({
    enqueue: previewQueue(work => {
      queued++;
      return queue.enqueue(work, false);
    }, () => view, () => 0, e => errors.push(e)),
    send: async (...args) => { heard.push(args); },
  }, run => { frame = run; return 1; }, () => { frame = null; });
  return {
    move: (value: number | null, field: "pan" | "volume" = "volume") =>
      preview.update({ generation: view.generation, replacements: 0 }, 7, field, value),
    tick: () => { const run = frame; frame = null; run?.(); },
    replace: () => { view = { ...view, generation: view.generation + 1 }; },
    remove: () => { view = { ...view, channels: [] }; },
    errors,
    count: () => queued,
    queue, heard,
  };
}

it("replaces a queued move with the latest value and keeps the two controls independent", async () => {
  const r = rig();
  let release!: () => void;
  void r.queue.enqueue(() => new Promise<void>(resolve => { release = resolve; }));
  await Promise.resolve();
  r.move(0.9);
  r.move(0.8);
  r.tick();
  r.move(0.7);
  r.move(-0.4, "pan");
  r.tick();
  r.move(0.6);
  r.tick();
  expect(r.count()).toBe(2);
  expect(r.heard).toEqual([]);
  release();
  await r.queue.flush();
  expect(r.heard).toEqual([[7, "volume", 0.6], [7, "pan", -0.4]]);
});

it("drops a delayed move, then restores without a value after commit and before the next gesture", async () => {
  const r = rig();
  r.move(0.7);
  r.tick();
  await r.queue.flush();
  r.move(0.6);
  r.tick();
  void r.queue.enqueue(async () => { r.heard.push("commit"); });
  r.move(null);
  r.move(1.3);
  r.tick();
  await r.queue.flush();
  expect(r.heard).toEqual([[7, "volume", 0.7], "commit", [7, "volume", null], [7, "volume", 1.3]]);
});

it("a move cancelled before its frame and a previous project's queued move both stay silent", async () => {
  const r = rig();
  r.move(1.2);
  r.move(null);
  r.tick();
  expect(r.count()).toBe(0);
  r.move(1.5);
  r.tick();
  r.replace();
  r.move(0.2);
  r.tick();
  await r.queue.flush();
  expect(r.heard).toEqual([[7, "volume", 0.2]]);
});


it("a removed channel receives neither a late preview nor its cancellation", async () => {
  const r = rig();
  r.move(0.4);
  r.tick();
  await r.queue.flush();
  r.move(0.2, "pan");
  r.tick();
  r.move(null);
  r.remove();
  expect(await r.queue.flush()).toBe(true);
  expect(r.heard).toEqual([[7, "volume", 0.4]]);
  expect(r.errors).toEqual([]);
});

it("a failed preview warns once without refusing the following save or leaking into another project", async () => {
  const queue = new ProjectCommandQueue();
  const view = project([channel(7, "Kick")]);
  let replacements = 0;
  const errors: unknown[] = [];
  const send = previewQueue(work => queue.enqueue(work, false), () => view, () => replacements, e => errors.push(e));
  const origin = { generation: view.generation, replacements };
  await send(origin, 7, async () => { throw "full"; });
  await send(origin, 7, async () => { replacements++; throw "late"; });
  expect(errors).toEqual(["full"]);
  expect(await queue.flush()).toBe(true);
});
