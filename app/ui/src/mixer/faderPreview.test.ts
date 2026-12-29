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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function heldLevel() {
  let frame: (() => void) | undefined;
  const movedAgain = deferred<void>();
  const panStarted = deferred<void>();
  const finishPan = deferred<void>();
  const session = {
    held: null as number | null,
    stored: 0,
    commit(value: number) {
      this.stored = value;
      if (this.held === value) this.held = null;
    },
  };
  const preview = new FaderPreview(async ({ field }, value) => {
    if (field === "level") {
      session.held = value;
      if (value === -12) movedAgain.resolve();
    } else {
      panStarted.resolve();
      await finishPan.promise;
    }
  }, run => { frame = run; return 1; }, () => { frame = undefined; });
  const move = (target: typeof level | typeof pan, value: number) => {
    preview.move(target, value);
    frame!();
  };
  move(level, -6);
  expect(session.held).toBe(-6);
  return { preview, session, move, panStarted, finishPan, movedAgain };
}

it("a key step corrects a failed release while pan delays the restore", async () => {
  const { preview, session, move, panStarted, finishPan } = heldLevel();
  const answer = deferred<boolean>();
  const failed = preview.release(level, -6, () => answer.promise);
  move(pan, 0.5);
  await panStarted.promise;
  answer.resolve(false);
  // Let the failed command queue its restore behind the pan request.
  await Promise.resolve();
  const step = preview.release(level, -3, async release => {
    await release.before;
    session.commit(release.value);
    release.answered = true;
    return true;
  });
  finishPan.resolve();
  expect(await failed).toBe(false);
  expect(await step).toBe(true);
  expect(session.stored).toBe(-3);
  expect(session.held).toBeNull();
});

it("Escape after the first commit but before its reply leaves no preview", async () => {
  const { preview, session, move, movedAgain } = heldLevel();
  const answer = deferred<boolean>();
  const release = preview.release(level, -6, async request => {
    await request.before;
    request.answered = await answer.promise;
    return true;
  });
  move(level, -12);
  await movedAgain.promise;
  session.commit(-6);
  expect(session.held).toBe(-12);
  await preview.cancel(level);
  expect(session.held).toBe(-6);
  answer.resolve(true);
  expect(await release).toBe(true);
  expect(session.held).toBeNull();
  expect(session.stored).toBe(-6);
});
