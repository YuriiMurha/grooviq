import { expect, it } from "vitest";
import { ProjectCommandQueue } from "../project/pending";
import { channel, project } from "../test/fakeEngine";
import { MixPreview } from "./mixPreview";
import { runPreview } from "../project/previewQueue";

function rig(pending?: Promise<void>) {
  const queue = new ProjectCommandQueue();
  const heard: unknown[] = [];
  let frame: (() => void) | null = null;
  let view = { ...project([channel(7, "Kick")]), generation: 18 };
  const errors: unknown[] = [];
  let queued = 0;
  const preview = new MixPreview({
    enqueue: (origin, id, work) => {
      queued++;
      return queue.enqueue(() => runPreview(origin, id, work, () => view, () => 0, e => errors.push(e)), false);
    },
    send: async (...args) => { heard.push(args); await pending; },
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

it("hears the next frame of a continuing drag once the first move was sent", async () => {
  const r = rig();
  for (const value of [0.8, 0.5]) {
    r.move(value);
    r.tick();
    await r.queue.flush();
  }
  expect(r.heard).toEqual([[18, 7, "volume", 0.8], [18, 7, "volume", 0.5]]);
});

it("orders a release behind a preview already in flight", async () => {
  let release!: () => void;
  const r = rig(new Promise(resolve => { release = resolve; }));
  r.move(0.7);
  r.tick();
  await Promise.resolve();
  expect(r.heard).toEqual([[18, 7, "volume", 0.7]]);
  r.move(null);
  release();
  await r.queue.flush();
  expect(r.heard).toEqual([[18, 7, "volume", 0.7], [18, 7, "volume", null]]);
});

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
  expect(r.heard).toEqual([[18, 7, "volume", 0.6], [18, 7, "pan", -0.4]]);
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
  expect(r.heard).toEqual([[18, 7, "volume", 0.7], "commit", [18, 7, "volume", null], [18, 7, "volume", 1.3]]);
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
  expect(r.heard).toEqual([[19, 7, "volume", 0.2]]);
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
  expect(r.heard).toEqual([[18, 7, "volume", 0.4]]);
  expect(r.errors).toEqual([]);
});

it("a failed preview warns once without refusing the following save or leaking into another project", async () => {
  const queue = new ProjectCommandQueue();
  const view = project([channel(7, "Kick")]);
  let replacements = 0;
  const errors: unknown[] = [];
  const origin = { generation: view.generation, replacements };
  const send = (work: () => Promise<void>) =>
    queue.enqueue(() => runPreview(origin, 7, work, () => view, () => replacements, e => errors.push(e)), false);
  await send(async () => { throw "full"; });
  await send(async () => { replacements++; throw "late"; });
  expect(errors).toEqual(["full"]);
  expect(await queue.flush()).toBe(true);
});
