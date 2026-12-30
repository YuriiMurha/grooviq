import { expect, it, vi } from "vitest";
import { hasPendingInput } from "../project/pending";
import type { NotesAck } from "../api/notes";
import { CommitQueue, rollEditsSettled, type NotesApi } from "./commitQueue";
import { NoteStore } from "./noteStore";

function deferred<Value>() {
  let resolve: (value: Value) => void = () => { throw new Error("uninitialized"); };
  let reject: (error: unknown) => void = () => { throw new Error("uninitialized"); };
  const promise = new Promise<Value>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function setup() {
  const store = new NoteStore(); store.load(1, []);
  const api: NotesApi = { notesEdit: async () => { throw new Error("unexpected edit"); }, patternNotes: async () => ({ revision: 1, notes: [] }) };
  return new CommitQueue(store, api);
}
const turn = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };

it("holds one position behind prior notes and ahead of later commands through refresh", async () => {
  const queue = setup(); const prior = deferred<NotesAck | null>(); const refresh = deferred<void>(); const trace: string[] = [];
  queue.run(() => { trace.push("prior"); return prior.promise; });
  const barrier = queue.barrier(async () => { trace.push("history"); await refresh.promise; trace.push("refresh"); return 42; }, () => false);
  queue.run(async () => { trace.push("later"); return null; });
  expect(trace).toEqual(["prior"]);
  prior.resolve(null); await turn(); expect(trace).toEqual(["prior", "history"]);
  refresh.resolve(); expect(await barrier).toEqual({ status: "completed", value: 42 });
  await queue.idle(); expect(trace).toEqual(["prior", "history", "refresh", "later"]);
});
it.each(["drag", "generation", "pattern"] as const)("cancels a queued barrier without failing settlement after %s changes", async (change) => {
  const queue = setup(); const prior = deferred<NotesAck | null>(); let drag = false;
  queue.run(() => prior.promise);
  const command = vi.fn(async () => 42); const barrier = queue.barrier(command, () => drag);
  if (change === "drag") drag = true;
  if (change === "generation") queue.setGeneration(2);
  if (change === "pattern") queue.setPatternId(9);
  prior.resolve(null); await turn();
  expect(await barrier).toMatchObject({ status: "cancelled" }); expect(command).not.toHaveBeenCalled();
  await queue.idle(); expect(await queue.flush()).toBe(true);
});
it("rejects invocation during an active drag without calling the callback", async () => {
  const queue = setup(); const command = vi.fn(async () => 1);
  expect(await queue.barrier(command, () => true)).toEqual({ status: "cancelled", reason: "blocked" });
  expect(command).not.toHaveBeenCalled();
});
it("prior note rejection cancels queued barriers and leaves flush usable", async () => {
  const queue = setup(); const prior = deferred<NotesAck | null>();
  queue.run(() => prior.promise); const command = vi.fn(async () => 1);
  const barrier = queue.barrier(command, () => false);
  prior.reject(new Error("native refused"));
  expect(await barrier).toEqual({ status: "cancelled", reason: "priorFailure" });
  await queue.idle(); expect(command).not.toHaveBeenCalled();
  expect(await queue.flush()).toBe(false); expect(await queue.flush()).toBe(true);
});
it("callback throws settle a discriminated failure and count against flush", async () => {
  const queue = setup(); const error = new Error("native refused");
  expect(await queue.barrier(async () => { throw error; }, () => false)).toEqual({ status: "cancelled", reason: "failed", error });
  expect(await queue.flush()).toBe(false);
});
it("native refusal is a returned value, never successful settlement", async () => {
  const queue = setup();
  const result = await queue.barrier(async (): Promise<{ status: "applied" | "refused" }> => ({ status: "refused" }), () => false, (value) => value.status === "applied");
  expect(result).toEqual({ status: "completed", value: { status: "refused" } });
  expect(await queue.flush()).toBe(false);
});
it("detach cancels only barriers and retains an ordinary queued edit command", async () => {
  const queue = setup(); const prior = deferred<NotesAck | null>(); const later = vi.fn(async () => null);
  queue.run(() => prior.promise);
  const barrier = queue.barrier(async () => 1, () => false); queue.run(later);
  queue.detachBarriers(); expect(await barrier).toEqual({ status: "cancelled", reason: "detached" });
  prior.resolve(null); await queue.idle(); expect(later).toHaveBeenCalledTimes(1);
  expect(await queue.flush()).toBe(true);
});
it("replacement cancels inflight promise immediately and a late answer cannot free a new epoch", async () => {
  const queue = setup(); const old = deferred<number>(); const next = deferred<NotesAck | null>();
  let valid: () => boolean = () => true;
  const barrier = queue.barrier((still) => { valid = still; return old.promise; }, () => false);
  queue.replacing(); expect(await barrier).toEqual({ status: "cancelled", reason: "stale" }); expect(valid()).toBe(false);
  queue.setGeneration(2); queue.reopened(); await turn(); queue.run(() => next.promise);
  const later = vi.fn(async () => null); queue.run(later);
  old.resolve(1); await turn(); expect(later).not.toHaveBeenCalled(); expect(queue.unsettled()).toBe(true);
  next.resolve(null); await queue.idle(); expect(later).toHaveBeenCalledTimes(1);
});
it("barrier callback does not require flushing or settling its own queue", async () => {
  const queue = setup();
  expect(await queue.barrier(async (still) => still() ? 3 : 0, () => false)).toEqual({ status: "completed", value: 3 });
  await queue.idle();
});

it("native invalidation waits for barrier exit and never overwrites current store revision", async () => {
  const store = new NoteStore(); store.load(1, []);
  let fetches = 0;
  const queue = new CommitQueue(store, { notesEdit: async () => { throw new Error("unused"); },
    patternNotes: async () => { fetches++; return { revision: 2, notes: [] }; } });
  const refresh = deferred<void>();
  const barrier = queue.barrier(async () => {
    queue.invalidateHistory({ generation: 0, patternId: 0, revision: 2 });
    expect(fetches).toBe(0); expect(store.revision).toBe(1);
    await refresh.promise; return true;
  }, () => false);
  expect(fetches).toBe(0); refresh.resolve(); await barrier; await queue.idle();
  expect(fetches).toBe(1); expect(store.revision).toBe(2);
});
it.each([{ generation: 1, patternId: 0, revision: 5 }, { generation: 0, patternId: 9, revision: 5 }])("mismatched native target %j cannot refresh current notes", async (stamp) => {
  const store = new NoteStore(); store.load(1, []); const fetch = vi.fn(async () => ({ revision: 1, notes: [] }));
  const queue = new CommitQueue(store, { notesEdit: async () => { throw new Error("unused"); }, patternNotes: fetch });
  queue.invalidateHistory(stamp); await queue.idle();
  expect(fetch).not.toHaveBeenCalled(); expect(store.revision).toBe(1);
});
it("same-revision native invalidation still fetches actual notes after barrier exit", async () => {
  const store = new NoteStore(); store.load(1, []); const fetch = vi.fn(async () => ({ revision: 1, notes: [] }));
  const queue = new CommitQueue(store, { notesEdit: async () => { throw new Error("unused"); }, patternNotes: fetch });
  await queue.barrier(async () => { queue.invalidateHistory({ generation: 0, patternId: 0, revision: 1 }); return true; }, () => false);
  await queue.idle(); expect(fetch).toHaveBeenCalledTimes(1);
});
it("a deferred old-epoch invalidation cannot announce its revision in the replacement", async () => {
  const store = new NoteStore(); store.load(1, []);
  const fetch = vi.fn(async () => ({ revision: 1, notes: [] }));
  const queue = new CommitQueue(store, { notesEdit: async () => { throw new Error("unused"); }, patternNotes: fetch });
  const held = deferred<void>();
  const barrier = queue.barrier(async () => {
    queue.invalidateHistory({ generation: 0, patternId: 0, revision: 99 }); await held.promise;
  }, () => false);
  queue.replacing(); queue.setGeneration(1); queue.reopened(); held.resolve();
  expect(await barrier).toMatchObject({ status: "cancelled" });
  await queue.idle(); expect(store.revision).toBe(1); expect(fetch).toHaveBeenCalledTimes(1);
});
it("later optimistic edit keeps its old stamp and is honestly refused after native history", async () => {
  const store = new NoteStore(); store.load(1, []); const sent: number[] = [];
  const queue = new CommitQueue(store, {
    notesEdit: async (edit) => { sent.push(edit.baseRevision); throw new Error("stale notes revision"); },
    patternNotes: async () => ({ revision: 2, notes: [] }),
  });
  const held = deferred<void>();
  const barrier = queue.barrier(async () => {
    queue.invalidateHistory({ generation: 0, patternId: 0, revision: 2 }); await held.promise;
  }, () => false);
  queue.commit({ add: [], update: [], delete: [] });
  held.resolve(); await barrier; await queue.idle();
  expect(sent).toEqual([1]); expect(await queue.flush()).toBe(false); expect(store.revision).toBe(2);
});

it.each(["refused", "failed"] as const)("detaching still counts a real %s operation once", async outcome => {
  const queue = setup();
  const gate = deferred<boolean>();
  const result = queue.barrier(() => gate.promise, () => false, accepted => accepted);
  queue.detachBarriers();
  if (outcome === "failed") gate.reject(new Error("not saved"));
  else gate.resolve(false);
  await result;
  expect(await queue.flush()).toBe(false);
  expect(await queue.flush()).toBe(true);
});

it("a replacement retires an already detached callback before its late answer", async () => {
  const queue = setup();
  const gate = deferred<boolean>();
  const result = queue.barrier(() => gate.promise, () => false, value => value);
  queue.detachBarriers();
  queue.replacing();
  expect(await result).toEqual({ status: "cancelled", reason: "stale" });
  queue.setGeneration(2);
  queue.reopened();
  expect(await queue.flush()).toBe(true);
  gate.resolve(false);
  await turn();
  expect(await queue.flush()).toBe(true);
});

it.each([false, true])("a pattern switch during Undo reports only a lost note (drawn: %s)", async drawn => {
  const store = new NoteStore();
  store.load(1, []);
  const notesEdit = vi.fn();
  const queue = new CommitQueue(store, { notesEdit, patternNotes: async () => ({ revision: 1, notes: [] }) });
  const reply = deferred<void>();
  const undo = queue.barrier(async () => {
    await reply.promise;
    queue.setPatternId(9);
    return true;
  }, () => false);
  if (drawn) {
    queue.commit({ add: [{ id: -1, channel: 1, tick: 480, length: 240, key: 60, velocity: 0.8, slide: false }],
      update: [], delete: [] });
    expect(store.count).toBe(1);
  }
  reply.resolve();
  await undo;
  await queue.idle();
  expect(queue.stamp().patternId).toBe(9);
  expect(store.count).toBe(0);
  expect(notesEdit).not.toHaveBeenCalled();
  expect(await rollEditsSettled()).toBe(!drawn);
  expect(await rollEditsSettled()).toBe(true);
});

it.each(["command", "edit"] as const)("dropping a stale queued %s counts only missing notes", async kind => {
  const queue = setup();
  const prior = deferred<NotesAck | null>();
  queue.run(() => prior.promise);
  const later = vi.fn(async () => null);
  if (kind === "command") queue.run(later);
  else queue.commit({ add: [{ id: -1, channel: 1, tick: 0, length: 240, key: 60, velocity: 1, slide: false }],
    update: [], delete: [] });
  queue.setGeneration(2);
  prior.resolve(null);
  await queue.idle();
  expect(hasPendingInput()).toBe(false);
  expect(await queue.flush()).toBe(kind === "command");
  expect(later).not.toHaveBeenCalled();
  expect(await queue.flush()).toBe(true);
});
