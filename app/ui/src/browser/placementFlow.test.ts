import { afterEach, expect, test, vi } from "vitest";
import { setRollHistory, trackDrags } from "../project/noteHistory";
import { CommitQueue } from "../roll/commitQueue";
import { NoteStore } from "../roll/noteStore";
import { publishInOrder, waitForDialog } from "./placementBinding";
import { ProjectCommandQueue, TransitionWork, registerAdjustment } from "../project/pending";
import { placementFlow, placementProblem, placementRequest, type PlacementCommands, type PlacementSession } from "./placementFlow";

afterEach(() => vi.useRealTimers());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const project = { generation: 7, replacements: 4 };
  const sound = { root: 3, revision: "9007199254740993", id: "a".repeat(32) };
  const input = {
    project: { ...project }, sound,
    destination: { kind: "hit" as const, pattern: { generation: 7, revision: 3, patternId: 23 }, step: 4 },
  };
  const receipt = { undo: { token: "7:1:42" } };
  type Commands = PlacementCommands<typeof receipt>;
  const commands = {
    prepare: vi.fn<Commands["prepare"]>().mockResolvedValue(11),
    commit: vi.fn<Commands["commit"]>().mockResolvedValue(receipt),
    clear: vi.fn<Commands["clear"]>().mockResolvedValue(null),
  };
  const session = {
    current: vi.fn<PlacementSession<typeof receipt>["current"]>(() => project),
    stamp: () => project,
    ids: vi.fn<PlacementSession<typeof receipt>["ids"]>(() => [1]),
    settle: vi.fn(async () => true),
    ordered: vi.fn<PlacementSession<typeof receipt>["ordered"]>(edit => edit()),
    publish: vi.fn(),
    recover: vi.fn<PlacementSession<typeof receipt>["recover"]>().mockResolvedValue([1]),
  } satisfies PlacementSession<typeof receipt>;
  const flow = placementFlow(commands, session);
  return { project, receipt, commands, session, input, flow };
}

test("all destinations keep IDs and full precision while excluding native paths and display fields", () => {
  const { input } = fixture();
  const sound = { ...input.sound, name: "Bell", folder: "Pack", path: "other.wav" };
  const expected = { generation: 7, ...input.sound };
  expect(placementRequest({ ...input, sound })).toEqual({ ...expected, destination: { kind: "hit", pattern: 23, step: 4 } });
  expect(placementRequest({ ...input, sound, destination: { kind: "append" } })).toEqual({ ...expected, destination: { kind: "append" } });
  expect(placementRequest({ ...input, sound, destination: { kind: "clip", stamp: { generation: 7, revision: 1 }, track: 42, startTick: 960 } }))
    .toEqual({ ...expected, destination: { kind: "clip", track: 42, startTick: 960 } });
});

test("one page reset finishes before any preparation and cannot rebind the captured request", async () => {
  const { flow, commands, session, input, receipt } = fixture();
  const gate = deferred<void>();
  commands.clear.mockReturnValueOnce(gate.promise);
  const started = flow.start();
  expect(flow.start()).toBe(started);
  const pending = flow.submit(input);
  const expected = placementRequest(input);
  input.sound.id = "changed";
  input.destination.step++;
  input.project.generation++;
  expect(commands.prepare).not.toHaveBeenCalled();
  gate.resolve();
  await pending;
  expect(commands.clear).toHaveBeenCalledTimes(1);
  expect(commands.prepare).toHaveBeenCalledExactlyOnceWith(expected);
  expect(commands.commit).toHaveBeenCalledExactlyOnceWith(11);
  expect(session.publish).toHaveBeenCalledExactlyOnceWith(receipt, { generation: 7, replacements: 4 }, false);
});

test("Escape during startup never prepares or cancels someone else's ticket", async () => {
  const { flow, commands, input } = fixture();
  const gate = deferred<void>();
  commands.clear.mockReturnValueOnce(gate.promise);
  const pending = flow.submit(input);
  expect(flow.cancelPlacement()).toBe(true);
  gate.resolve();
  await expect(pending).rejects.toBe("cancelled");
  expect(commands.prepare).not.toHaveBeenCalled();
  expect(commands.clear).toHaveBeenCalledTimes(1);
});

test("Escape while preparing waits for the page-wide clear and retires a late ticket by ID", async () => {
  const { flow, commands, input, session } = fixture();
  const slow = deferred<number>();
  const gate = deferred<void>();
  await flow.start();
  commands.clear.mockReturnValueOnce(gate.promise);
  commands.prepare.mockReturnValueOnce(slow.promise);
  const pending = flow.submit(input);
  await vi.waitFor(() => expect(commands.prepare).toHaveBeenCalledTimes(1));
  expect(flow.cancelPlacement()).toBe(true);
  expect(commands.clear.mock.calls).toEqual([[undefined], [undefined]]);
  slow.resolve(27);
  const next = flow.submit(input);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(commands.prepare).toHaveBeenCalledTimes(1);
  gate.resolve();
  await expect(pending).rejects.toBe("cancelled");
  expect(commands.clear.mock.calls.at(-1)).toEqual([27]);
  await next;
  expect(session.ordered).toHaveBeenCalledTimes(1);
  expect(commands.commit).toHaveBeenCalledExactlyOnceWith(11);
});

test("the project queue stays free while decoding, then settles the last control before publication", async () => {
  const { flow, commands, input, session } = fixture();
  const slow = deferred<number>();
  commands.prepare.mockReturnValueOnce(slow.promise);
  const finish = vi.fn();
  const unregister = registerAdjustment(finish, () => false);
  try {
    const pending = flow.submit(input);
    await Promise.resolve();
    expect(session.ordered).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    slow.resolve(9);
    await pending;
    expect(finish).toHaveBeenCalledBefore(session.settle);
    expect(session.settle).toHaveBeenCalledBefore(session.ordered);
    expect(commands.commit).toHaveBeenCalledExactlyOnceWith(9);
  } finally { unregister(); }
});

for (const cause of ["escape", "replacement"] as const) {
  test(cause + " before queue admission releases only the prepared ticket", async () => {
    const { flow, commands, project, input, session } = fixture();
    session.settle.mockImplementationOnce(async () => {
      if (cause === "escape") flow.cancelPlacement();
      if (cause === "replacement") project.replacements++;
      return true;
    });
    await expect(flow.submit(input)).rejects.toBe("cancelled");
    expect(commands.clear.mock.calls).toEqual([[undefined], [11]]);
    expect(commands.commit).not.toHaveBeenCalled();
    expect(session.ordered).not.toHaveBeenCalled();
  });
}

test("a replacement inside the queue cannot receive the held edit", async () => {
  const { flow, commands, project, input, session } = fixture();
  session.ordered.mockImplementationOnce(async edit => { project.generation++; await edit(); });
  await expect(flow.submit(input)).rejects.toBe("cancelled");
  expect(commands.commit).not.toHaveBeenCalled();
  expect(commands.clear).toHaveBeenLastCalledWith(11);
});

test("Escape after send never clears the edit, and publication carries its Undo and late-arrival signal", async () => {
  const { flow, commands, project, input, session, receipt } = fixture();
  commands.commit.mockImplementationOnce(async () => {
    expect(flow.cancelPlacement()).toBe(true);
    return receipt;
  });
  await flow.submit(input);
  expect(commands.commit).toHaveBeenCalledTimes(1);
  expect(commands.clear).toHaveBeenCalledTimes(1);
  expect(session.publish).toHaveBeenCalledExactlyOnceWith(receipt, project, true);
  expect(flow.cancelPlacement()).toBe(false);
});

test("a replaced project cannot adopt a late commit or retry it", async () => {
  const { flow, commands, project, input, session, receipt } = fixture();
  commands.commit.mockImplementationOnce(async () => { project.replacements++; return receipt; });
  await expect(flow.submit(input)).rejects.toBe("cancelled");
  expect(session.publish).not.toHaveBeenCalled();
  expect(commands.commit).toHaveBeenCalledTimes(1);
});

test("a lost commit reply triggers one refresh and no second edit", async () => {
  const { flow, commands, project, input, session } = fixture();
  commands.commit.mockRejectedValueOnce(new Error("lost reply"));
  await expect(flow.submit(input)).rejects.toBe("notAdded");
  expect(session.recover).toHaveBeenCalledExactlyOnceWith(project, false, expect.any(AbortSignal));
  expect(commands.clear).toHaveBeenLastCalledWith(11);
  expect(session.publish).not.toHaveBeenCalled();
  expect(commands.commit).toHaveBeenCalledTimes(1);
});

test("native rejections keep their identity and never cause a retry", async () => {
  const { flow, commands, input, session } = fixture();
  commands.prepare.mockRejectedValueOnce({ kind: "library", reason: "stale" });
  await expect(flow.submit(input)).rejects.toBe("stale");
  const expired = { kind: "expired" };
  commands.commit.mockRejectedValueOnce(expired);
  await expect(flow.submit(input)).rejects.toBe(expired);
  expect(commands.clear.mock.calls).toEqual([[undefined], [11]]);
  expect(session.recover).not.toHaveBeenCalled();
  expect(placementProblem({ kind: "library", reason: "busy" }).code).toBe("busy");
  expect(placementProblem({ kind: "driveUnresponsive" }).code).toBe("driveUnresponsive");
  expect(placementProblem({ kind: "cancelled" }).code).toBe("cancelled");
});

test("a failed page clear blocks the read, then the next attempt clears again", async () => {
  const { commands, input, flow } = fixture();
  commands.clear.mockRejectedValueOnce(new Error("offline"));
  await expect(flow.submit(input)).rejects.toBe("workerFailed");
  expect(commands.prepare).not.toHaveBeenCalled();
  await flow.submit(input);
  expect(commands.clear).toHaveBeenCalledTimes(2);
  expect(commands.commit).toHaveBeenCalledTimes(1);
});

test("even a queue callback invoked twice cannot commit the same gesture again", async () => {
  const { session, commands, input, flow } = fixture();
  session.ordered.mockImplementationOnce(async edit => { await edit(); await edit(); });
  await flow.submit(input);
  expect(commands.commit).toHaveBeenCalledTimes(1);
  expect(session.publish).toHaveBeenCalledTimes(1);
});

test("blocking new input after send does not drop the same project's reply", async () => {
  const { flow, commands, input, receipt, session } = fixture();
  commands.commit.mockImplementationOnce(async () => { session.current.mockReturnValue(null); return receipt; });
  await flow.submit(input);
  expect(session.publish).toHaveBeenCalledTimes(1);
});

for (const stage of ["prepare", "settle", "ordered"] as const) {
  test("Escape releases a stuck " + stage + " and a late continuation cannot commit", async () => {
    const { flow, commands, input, session } = fixture();
    const entered = deferred<void>();
    const gate = deferred<void>();
    const hold = async () => { entered.resolve(); await gate.promise; };
    if (stage === "prepare") commands.prepare.mockImplementationOnce(async () => { await hold(); return 71; });
    if (stage === "settle") session.settle.mockImplementationOnce(async () => { await hold(); return true; });
    if (stage === "ordered") session.ordered.mockImplementationOnce(async edit => { await hold(); await edit(); });
    const first = flow.submit(input);
    await entered.promise;
    expect(flow.cancelPlacement()).toBe(true);
    await expect(first).rejects.toBe("cancelled");
    await flow.submit(input);
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(commands.commit).toHaveBeenCalledExactlyOnceWith(11);
    if (stage === "prepare") expect(commands.clear).toHaveBeenLastCalledWith(71);
    else expect(commands.clear).toHaveBeenLastCalledWith(11);
  });
}

test("readback finds a new clip without a second command or a guessed Undo", async () => {
  const { flow, commands, session, input } = fixture();
  commands.commit.mockRejectedValueOnce(new Error("reply lost"));
  session.recover.mockResolvedValueOnce([1, 3]);
  await expect(flow.submit({ ...input, destination: {kind:"clip", track:9, startTick:240, stamp:{generation:7, revision:3}} })).resolves.toEqual({ escapeAfterSend: false });
  expect(session.recover.mock.calls[0][1]).toBe(true);
  expect(session.publish).not.toHaveBeenCalled();
  expect(commands.commit).toHaveBeenCalledTimes(1);
  expect(commands.clear).toHaveBeenLastCalledWith(11);
});

test("readback has a ten second limit and invalidates late work", async () => {
  vi.useFakeTimers();
  const { flow, commands, session, input } = fixture();
  commands.commit.mockRejectedValueOnce(new Error("reply lost"));
  session.recover.mockReturnValueOnce(new Promise(() => {}));
  const pending = expect(flow.submit(input)).rejects.toBe("uncertain");
  await vi.advanceTimersByTimeAsync(9999);
  expect(flow.active()).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(session.recover.mock.calls[0][2].aborted).toBe(true);
  expect(flow.active()).toBe(false);
});

test("without an accepted list of IDs a readback cannot prove addition", async () => {
  const { flow, commands, session, input } = fixture();
  session.ids.mockReturnValueOnce(null);
  commands.commit.mockRejectedValueOnce(new Error("lost reply"));
  session.recover.mockResolvedValueOnce([1, 2]);
  await expect(flow.submit(input)).rejects.toBe("uncertain");
  expect(session.publish).not.toHaveBeenCalled();
});

test("two waiters recheck ownership when the same active placement finishes", async () => {
  const { flow, commands, input } = fixture();
  const first = deferred<number>();
  const second = deferred<number>();
  commands.prepare.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const a = flow.submit(input);
  const b = flow.submit(input);
  const c = flow.submit(input);
  const finished = Promise.all([a, b, c]);
  first.resolve(41);
  await a;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(commands.prepare).toHaveBeenCalledTimes(2);
  second.resolve(42);
  await finished;
  expect(commands.commit.mock.calls).toEqual([[41], [42], [11]]);
});

test("failed ticket cleanup requires another page clear before the next read", async () => {
  const { flow, session, commands, input } = fixture();
  await flow.start();
  session.ordered.mockRejectedValueOnce(new Error("queue unavailable"));
  commands.clear.mockRejectedValueOnce(new Error("disconnected"));
  await expect(flow.submit(input)).rejects.toBe("unsettled");
  await flow.submit(input);
  expect(commands.clear.mock.calls).toEqual([[undefined], [11], [undefined]]);
  expect(commands.clear.mock.invocationCallOrder[2]).toBeLessThan(commands.prepare.mock.invocationCallOrder[1]);
});

test("a receipt remains active through asynchronous publication", async () => {
  const { flow, session, input } = fixture();
  const gate = deferred<void>();
  session.publish.mockReturnValueOnce(gate.promise);
  const pending = flow.submit(input);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(session.publish).toHaveBeenCalledTimes(1);
  expect(flow.active()).toBe(true);
  gate.resolve();
  await pending;
  expect(flow.active()).toBe(false);
});

test("teardown after send does not mark the receipt as a late Escape", async () => {
  const { flow, session, commands, project, input, receipt } = fixture();
  commands.commit.mockImplementationOnce(async () => { flow.cancelPlacement(true); return receipt; });
  await flow.submit(input);
  expect(session.publish).toHaveBeenCalledExactlyOnceWith(receipt, project, false);
});

test("Escape after remount drops the new waiting sound and leaves the old send alone", async () => {
  const { flow, session, commands, project, input, receipt } = fixture();
  const gate = deferred<typeof receipt>();
  commands.commit.mockReturnValueOnce(gate.promise);
  const sent = flow.submit(input);
  await vi.waitFor(() => expect(commands.commit).toHaveBeenCalledTimes(1));
  flow.cancelPlacement(true);
  expect(flow.active()).toBe(false);
  const next = flow.submit(input);
  expect(flow.active()).toBe(true);
  expect(flow.cancelPlacement()).toBe(true);
  gate.resolve(receipt);
  await expect(next).rejects.toBe("cancelled");
  await sent;
  expect(commands.prepare).toHaveBeenCalledTimes(1);
  expect(session.publish).toHaveBeenCalledExactlyOnceWith(receipt, project, false);
});

test("queue admission failure is distinct from a media worker failure", async () => {
  const { flow, session, commands, input } = fixture();
  session.ordered.mockRejectedValueOnce(new Error("blocked"));
  await expect(flow.submit(input)).rejects.toBe("unsettled");
  expect(placementProblem("unsettled").code).toBe("unsettled");
  expect(commands.commit).not.toHaveBeenCalled();
  expect(commands.clear).toHaveBeenLastCalledWith(11);
});

test("Escape drops a waiter while the closed panel is still clearing its preparation", async () => {
  const { flow, commands, input } = fixture();
  await flow.start();
  const clearing = deferred<void>();
  const preparing = deferred<number>();
  commands.clear.mockReturnValueOnce(clearing.promise);
  commands.prepare.mockReturnValueOnce(preparing.promise);
  const old = expect(flow.submit(input)).rejects.toBe("cancelled");
  await vi.waitFor(() => expect(commands.prepare).toHaveBeenCalledTimes(1));
  flow.cancelPlacement(true);
  expect(flow.active()).toBe(false);
  const next = expect(flow.submit(input)).rejects.toBe("cancelled");
  expect(flow.active()).toBe(true);
  expect(flow.cancelPlacement()).toBe(true);
  await next;
  expect(flow.cancelPlacement()).toBe(false);
  expect(flow.active()).toBe(false);
  clearing.resolve();
  preparing.resolve(45);
  await old;
  expect(commands.prepare).toHaveBeenCalledTimes(1);
  expect(commands.commit).not.toHaveBeenCalled();
});

test("readback keeps the late Escape when the commit reply was lost", async () => {
  const { flow, commands, session, input } = fixture();
  commands.commit.mockImplementationOnce(async () => {
    flow.cancelPlacement();
    throw new Error("lost reply");
  });
  session.recover.mockResolvedValueOnce([1, 2]);
  await expect(flow.submit(input)).resolves.toEqual({ escapeAfterSend: true });
  expect(commands.commit).toHaveBeenCalledTimes(1);
});

test("a previous refusal and a second drag delay the first sound without losing it", async () => {
  vi.useFakeTimers();
  const { flow, commands, session, input } = fixture();
  const queue = new ProjectCommandQueue();
  const work = new TransitionWork();
  const roll = new CommitQueue(new NoteStore(), { notesEdit: vi.fn(), patternNotes: vi.fn() });
  const close = setRollHistory(roll);
  const win = new EventTarget();
  const untrack = trackDrags(win);
  const expires = performance.now() + 30_000;
  const valid = () => true;
  try {
    await queue.enqueue(async () => { throw "already reported"; }).catch(() => {});
    session.settle.mockImplementation(async () => {
      await waitForDialog(valid, valid, expires);
      return queue.flush();
    });
    const enqueue = vi.fn((job: () => Promise<void>) => queue.enqueue(job));
    enqueue.mockImplementationOnce(job => {
      const queued = queue.enqueue(job);
      win.dispatchEvent(new Event("pointerdown"));
      return queued;
    });
    session.ordered.mockImplementation(edit => publishInOrder(enqueue, work, valid, valid, edit, expires));
    const first = flow.submit(input);
    await vi.advanceTimersByTimeAsync(200);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(commands.commit).not.toHaveBeenCalled();
    expect(work.unsettled()).toBe(false);
    expect(flow.active()).toBe(true);
    win.dispatchEvent(new Event("pointerup"));
    await vi.advanceTimersByTimeAsync(40);
    await first;
    expect(commands.prepare).toHaveBeenCalledTimes(1);
    expect(commands.commit).toHaveBeenCalledExactlyOnceWith(11);
  } finally { untrack(); close(); await roll.flush(); }
});

test("each deferred turn waits before reacquiring the queues with the same ticket", async () => {
  vi.useFakeTimers();
  const { flow, commands, session, input } = fixture();
  session.ordered.mockResolvedValueOnce("deferred").mockResolvedValueOnce("deferred");
  const pending = flow.submit(input);
  await vi.advanceTimersByTimeAsync(39);
  expect(session.ordered).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(40);
  expect(session.ordered).toHaveBeenCalledTimes(2);
  expect(commands.commit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(commands.prepare).toHaveBeenCalledTimes(1);
  expect(commands.commit).toHaveBeenCalledExactlyOnceWith(11);
});

test("Undo cannot cancel a sent sound or mark it as a late Escape", async () => {
  const { commands, flow, input, receipt, project, session } = fixture();
  const reply = deferred<typeof receipt>();
  commands.commit.mockReturnValueOnce(reply.promise);
  const sent = flow.submit(input);
  await vi.waitFor(() => expect(commands.commit).toHaveBeenCalledTimes(1));
  expect(flow.cancelUnsent()).toBe(false);
  reply.resolve(receipt);
  await sent;
  expect(session.publish).toHaveBeenCalledExactlyOnceWith(receipt, project, false);
});

test("a second Undo cannot claim a preparation already stopped by Escape", async () => {
  const { commands, flow, input } = fixture();
  const gate = deferred<number>();
  commands.prepare.mockReturnValueOnce(gate.promise);
  const placed = flow.submit(input);
  await vi.waitFor(() => expect(commands.prepare).toHaveBeenCalledTimes(1));
  expect(flow.cancelPlacement()).toBe(true);
  expect(flow.cancelUnsent()).toBe(false);
  gate.resolve(11);
  await expect(placed).rejects.toBe("cancelled");
  expect(commands.commit).not.toHaveBeenCalled();
});

test("a lost swap reply cannot be proved by an unrelated new channel", async () => {
  const { flow, input, commands, session } = fixture();
  const destination = { kind: "swap" as const, channel: 1, sampleRevision: "7:1:0", name: "Kick" };
  expect(placementRequest({ ...input, destination }).destination)
    .toEqual({ kind: "swap", channel: 1, sampleRevision: "7:1:0", confirmed: 0 });
  commands.commit.mockRejectedValueOnce(new Error("lost"));
  session.recover.mockResolvedValueOnce([1, 2]);
  await expect(flow.submit({ ...input, destination })).rejects.toBe("uncertain");
  expect(session.recover).toHaveBeenCalledOnce();
  expect(session.publish).not.toHaveBeenCalled();
});
