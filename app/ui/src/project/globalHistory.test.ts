import { expect, it, vi } from "vitest";
import type { ProjectHistoryReply } from "../api/arrangement";
import { registerAdjustment } from "./pending";
import { CommitQueue } from "../roll/commitQueue";
import { NoteStore } from "../roll/noteStore";
import { setRollHistory } from "./noteHistory";
import { dispatchGlobalHistory, orderHistoryStep, type GlobalHistoryAdapter, type HistoryEffect, type HistoryResult } from "./globalHistory";

const origin = { generation: 7, replacements: 2 };
function harness(effect: HistoryEffect = { kind: "notes", pattern: 81 }) {
  const invoke = vi.fn(async (): Promise<ProjectHistoryReply> => ({ generation: 7, revision: 12, status: "applied", effect }));
  const refresh = vi.fn(async () => {});
  const adapter: GlobalHistoryAdapter = { isCurrent: () => true, blocked: () => false, settle: async () => true,
    ordered: (command) => command(), stamp: () => ({ generation: 7, revision: 11 }), invoke, refresh };
  return { adapter, invoke, refresh };
}
it.each<HistoryEffect>([{ kind: "notes", pattern: 81 }, { kind: "samplerTrim", channel: 42 }, { kind: "arrangement" }])("refreshes the exact native target $kind", async (effect) => {
  const { adapter, invoke, refresh } = harness(effect);
  await dispatchGlobalHistory(origin, false, adapter);
  expect(invoke).toHaveBeenCalledWith({ generation: 7, revision: 11 }, true);
  expect(refresh).toHaveBeenCalledWith(effect, expect.objectContaining({ generation: 7, revision: 12 }), origin);
});
it("empty history refreshes nothing; redo uses native undo=false", async () => {
  const { adapter, invoke, refresh } = harness({ kind: "empty" });
  expect(await dispatchGlobalHistory(origin, true, adapter)).toMatchObject({ status: "applied", effect: { kind: "empty" } });
  expect(invoke).toHaveBeenCalledWith({ generation: 7, revision: 11 }, false);
  expect(refresh).not.toHaveBeenCalled();
});
it("failed settlement never queues or invokes native history", async () => {
  const { adapter, invoke } = harness();
  const ordered = vi.fn(adapter.ordered);
  expect(await dispatchGlobalHistory(origin, false, { ...adapter, settle: async () => false, ordered })).toEqual({ status: "unsettled" });
  expect(ordered).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled();
});
it("native refusal is returned once without target refresh or retry", async () => {
  const { adapter, refresh } = harness();
  const reply: ProjectHistoryReply = { generation: 7, revision: 11, status: "refused", message: "Busy", reload: true };
  const invoke = vi.fn(async () => reply);
  expect(await dispatchGlobalHistory(origin, false, { ...adapter, invoke })).toBe(reply);
  expect(invoke).toHaveBeenCalledTimes(1); expect(refresh).not.toHaveBeenCalled();
});
it("samples the canonical stamp only when existing queues release the command", async () => {
  const { adapter, invoke } = harness(); let revision = 11;
  let release: () => Promise<HistoryResult> = async () => { throw new Error("not queued"); };
  const ordered = vi.fn((command: () => Promise<HistoryResult>) => new Promise<HistoryResult>((resolve) => {
    release = async () => { const result = await command(); resolve(result); return result; };
  }));
  const pending = dispatchGlobalHistory(origin, false, { ...adapter, ordered, stamp: () => ({ generation: 7, revision }) });
  await Promise.resolve(); expect(ordered).toHaveBeenCalledTimes(1); expect(invoke).not.toHaveBeenCalled();
  revision = 12; await release(); await pending;
  expect(invoke).toHaveBeenCalledWith({ generation: 7, revision: 12 }, true);
});
it.each(["replacement", "drag"] as const)("rechecks %s after waiting for ordering", async (cause) => {
  const { adapter, invoke } = harness(); let waiting = false;
  const result = await dispatchGlobalHistory(origin, false, { ...adapter,
    isCurrent: () => cause !== "replacement" || !waiting, blocked: () => cause === "drag" && waiting,
    ordered: (command) => { waiting = true; return command(); } });
  expect(result).toEqual({ status: cause === "replacement" ? "stale" : "blocked" });
  expect(invoke).not.toHaveBeenCalled();
});
it("a held reply from a replaced project cannot refresh a channel reused by the new project", async () => {
  const { adapter, refresh } = harness(); let current = true;
  let release: (reply: ProjectHistoryReply) => void = () => { throw new Error("not invoked"); };
  const invoke = vi.fn(() => new Promise<ProjectHistoryReply>((resolve) => { release = resolve; }));
  const pending = dispatchGlobalHistory(origin, false, { ...adapter, isCurrent: () => current, invoke });
  await Promise.resolve(); await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(1); current = false;
  release({ generation: 7, revision: 12, status: "applied", effect: { kind: "samplerTrim", channel: 42 } });
  expect(await pending).toEqual({ status: "stale" }); expect(refresh).not.toHaveBeenCalled();
});
it.each([{ generation: 8, revision: 12 }, { generation: 7, revision: 10 }])("rejects stale history acknowledgement %j", async (stamp) => {
  const { adapter, refresh } = harness();
  expect(await dispatchGlobalHistory(origin, false, { ...adapter, invoke: async () => ({ ...stamp, status: "applied", effect: { kind: "notes", pattern: 81 } }) })).toEqual({ status: "stale" });
  expect(refresh).not.toHaveBeenCalled();
});
it("does not settle during an active drag or mutate captured replacement identity", async () => {
  const { adapter, invoke } = harness(); const settle = vi.fn(async () => true);
  const notSent = vi.fn();
  expect(await dispatchGlobalHistory(origin, false, { ...adapter, blocked: () => true, settle, notSent })).toEqual({ status: "blocked" });
  expect(notSent).not.toHaveBeenCalled();
  expect(settle).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled();
  const captured = { ...origin };
  const isCurrent = vi.fn((at: typeof origin) => at.replacements === 2);
  await dispatchGlobalHistory(captured, false, { ...adapter, isCurrent, settle: async () => { captured.replacements = 3; return true; } });
  expect(isCurrent.mock.calls.every(([at]) => at.replacements === 2)).toBe(true);
});

it("replacement during the execution stamp read aborts before native history", async () => {
  const { adapter, invoke } = harness(); let current = true;
  let release: (stamp: { generation: number; revision: number }) => void = () => { throw new Error("not reading"); };
  const stamp = vi.fn(() => new Promise<{ generation: number; revision: number }>((resolve) => { release = resolve; }));
  const pending = dispatchGlobalHistory(origin, false, { ...adapter, stamp, isCurrent: () => current });
  await Promise.resolve(); expect(stamp).toHaveBeenCalledTimes(1); current = false;
  release({ generation: 7, revision: 11 });
  expect(await pending).toEqual({ status: "stale" }); expect(invoke).not.toHaveBeenCalled();
});
it("active drag beginning during the native stamp read aborts before mutation", async () => {
  const { adapter, invoke } = harness(); let drag = false;
  const notSent = vi.fn();
  const result = await dispatchGlobalHistory(origin, false, { ...adapter, notSent, blocked: () => drag,
    stamp: async () => { drag = true; return { generation: 7, revision: 11 }; } });
  expect(result).toEqual({ status: "blocked" }); expect(invoke).not.toHaveBeenCalled();
  expect(notSent).toHaveBeenCalledTimes(1);
});

const settling = (token: string) => ({
  generation: 7, revision: 11, status: "refused" as const, reload: true as const,
  message: "Recording", reason: "recordingSettling" as const, token,
});

it("waits inside the ordered command and retries only the original history entry", async () => {
  vi.useFakeTimers();
  try {
    const { adapter, refresh } = harness();
    const ordered = vi.fn(adapter.ordered);
    const invoke = vi.fn(async () => settling("take-A"));
    const invokeHead = vi.fn().mockResolvedValueOnce(settling("take-A")).mockResolvedValue({
      generation: 7, revision: 13, status: "applied", effect: { kind: "arrangement" },
    });
    const result = dispatchGlobalHistory(origin, false, { ...adapter, ordered, invoke, invokeHead });
    await vi.advanceTimersByTimeAsync(15);
    expect(invokeHead).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(17);
    expect(await result).toMatchObject({ status: "applied", requested: { generation: 7, revision: 11 } });
    expect(invokeHead.mock.calls).toEqual([[7, true, "take-A"], [7, true, "take-A"]]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(ordered).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("a labelled redo cannot switch tokens while recording settles", async () => {
  vi.useFakeTimers();
  try {
    const { adapter, invoke } = harness();
    const invokeHead = vi.fn().mockResolvedValueOnce(settling("original")).mockResolvedValue(settling("different"));
    const result = dispatchGlobalHistory(origin, true, { ...adapter, invokeHead }, "original");
    await vi.advanceTimersByTimeAsync(48);
    expect(await result).toMatchObject({ status: "refused" });
    expect(invokeHead.mock.calls).toEqual([[7, false, "original"], [7, false, "original"]]);
    expect(invoke).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it.each(["replacement", "drag"] as const)("a %s while recording settles cancels the retry", async (cause) => {
  vi.useFakeTimers();
  try {
    const { adapter } = harness();
    const notSent = vi.fn();
    let interrupted = false;
    const invokeHead = vi.fn(async () => settling("original"));
    const result = dispatchGlobalHistory(origin, false, {
      ...adapter, notSent, invokeHead, blocked: () => cause === "drag" && interrupted,
      isCurrent: () => cause !== "replacement" || !interrupted,
    }, "original");
    await vi.advanceTimersByTimeAsync(8);
    interrupted = true;
    await vi.advanceTimersByTimeAsync(16);
    expect(await result).toEqual({ status: cause === "drag" ? "blocked" : "stale" });
    expect(notSent).toHaveBeenCalledTimes(cause === "drag" ? 1 : 0);
    expect(invokeHead).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("returns the refusal after two seconds without dispatching a different action", async () => {
  vi.useFakeTimers();
  try {
    const { adapter } = harness();
    const invokeHead = vi.fn(async () => settling("original"));
    const result = dispatchGlobalHistory(origin, false, { ...adapter, invokeHead }, "original");
    await vi.advanceTimersByTimeAsync(2100);
    expect(await result).toMatchObject({ status: "refused" });
    expect(invokeHead.mock.calls.length).toBeGreaterThan(1);
    expect(invokeHead.mock.calls.length).toBeLessThanOrEqual(126);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("rejects an invalid pattern list target before refreshing", async () => {
  const { adapter, refresh } = harness({ kind: "patternList", pattern: -1 });
  await expect(dispatchGlobalHistory(origin, false, adapter)).rejects.toThrow();
  expect(refresh).not.toHaveBeenCalled();
});

it("finishes pending adjustments before settlement checks whether history can proceed", async () => {
  const { adapter, invoke } = harness();
  let refused = false;
  const off = registerAdjustment(() => { refused = true; }, () => false);
  try {
    const result = await dispatchGlobalHistory(origin, false, { ...adapter, settle: async () => !refused });
    expect(result.status).toBe("unsettled");
    expect(invoke).not.toHaveBeenCalled();
  } finally { off(); }
});

it.each([false, true])("a roll detached before its turn reports one unsent action (redo: %s)", async redo => {
  const { adapter, invoke } = harness();
  const notSent = vi.fn();
  const close = setRollHistory({ run: vi.fn(), barrier: async () => ({ status: "cancelled", reason: "detached" }) });
  try {
    const result = await dispatchGlobalHistory(origin, redo, {
      ...adapter, notSent, ordered: command => orderHistoryStep(command, () => true),
    });
    expect(result.status).toBe("blocked");
    expect(notSent).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  } finally { close(); }
});

it("never suggests repeating a sent step with a stale reply", async () => {
  const { adapter } = harness();
  const notSent = vi.fn();
  const invoke = vi.fn(async (): Promise<ProjectHistoryReply> => ({
    status: "applied", generation: 7, revision: 10, effect: { kind: "notes", pattern: 1 },
  }));
  expect(await dispatchGlobalHistory(origin, false, { ...adapter, invoke, notSent })).toEqual({ status: "stale" });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(notSent).not.toHaveBeenCalled();
});

it("never suggests repeating a sent Undo when a pattern switch cancels its barrier", async () => {
  const roll = new CommitQueue(new NoteStore(), { notesEdit: vi.fn(), patternNotes: async () => ({ revision: 1, notes: [] }) });
  const close = setRollHistory(roll);
  const { adapter, invoke } = harness();
  const notSent = vi.fn();
  try {
    const result = await dispatchGlobalHistory(origin, false, {
      ...adapter, notSent, ordered: command => orderHistoryStep(command, () => true),
      invoke: () => {
        const reply = invoke();
        roll.setPatternId(2);
        return reply;
      },
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: "stale" });
    expect(notSent).not.toHaveBeenCalled();
  } finally { close(); await roll.flush(); }
});

it("a failed roll command cancels the history step behind it as stale", async () => {
  const roll = new CommitQueue(new NoteStore(), { notesEdit: vi.fn(), patternNotes: vi.fn() });
  const close = setRollHistory(roll);
  const { adapter, invoke } = harness();
  const notSent = vi.fn();
  try {
    const result = await dispatchGlobalHistory(origin, false, {
      ...adapter, notSent, ordered: command => {
        roll.run(async () => { throw new Error("prior failure"); });
        return orderHistoryStep(command, () => true);
      },
    });
    expect(result).toEqual({ status: "stale" });
    expect(invoke).not.toHaveBeenCalled();
    expect(notSent).not.toHaveBeenCalled();
  } finally { close(); await roll.flush(); }
});

it("propagates an invalid native notes target through the roll barrier without inviting a retry", async () => {
  const { adapter, invoke, refresh } = harness({ kind: "notes", pattern: -1 });
  const notSent = vi.fn();
  await expect(dispatchGlobalHistory(origin, false, {
    ...adapter, notSent, ordered: command => orderHistoryStep(command, () => true),
  })).rejects.toThrow("Invalid native history target");
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
  expect(notSent).not.toHaveBeenCalled();
});
