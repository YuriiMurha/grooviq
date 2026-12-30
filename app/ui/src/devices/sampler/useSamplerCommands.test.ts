// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SamplerAction, SamplerReply, SamplerRequest, SamplerView } from "../../api/sampler";
import { ProjectContext, type ProjectContextValue } from "../../project/context";
import { ProjectCommandQueue } from "../../project/pending";
import { project } from "../../test/fakeEngine";
import { useSamplerCommands } from "../useDeviceParams";
import { blockSound } from "./blockView";
import { useCuts } from "./useCuts";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
afterEach(cleanup);

const source = "0:9007199254740993:5";
function state(starts: number[], version: number, owner = source): SamplerView {
  return {
    channel: 1, name: "Loop", bpm: 120, beats: 4, unit: 4, rate: 48000, pattern: 0, revision: "0", quarantined: false,
    trim: { stamp: owner + ":" + version, frames: 48000, start: 0, end: 1, undo: null },
    recipe: starts.length === 1 ? null : {
      start: 0, end: 48000, mode: { kind: "slices" }, level: 1, key: null, tempo: null, fadeIn: 0, fadeOut: 0,
      slices: starts.map((start, i) => ({ start, trigger: start, key: 60 + i,
        settings: { slice: String(start), cents: 0, gain: 1, fadeOut: 0, reverse: false, muted: false } })),
    },
  };
}

function setup(initial: SamplerView, applied: SamplerView[] = [], affectedNotes = 0) {
  const view = project([]);
  const queue = new ProjectCommandQueue();
  const context: ProjectContextValue = {
    view, stamp: () => ({ generation: 0, replacements: 0 }), acceptedView: () => view,
    runFor: (origin, work) => queue.enqueue(async () => { await work(origin.generation); return true; }),
    setView: vi.fn(), apply: vi.fn(), run: vi.fn(),
  };
  const plans: { stamp: string; action: SamplerAction }[] = [];
  const errors: string[] = [];
  let latest = initial;
  invoke.mockImplementation(async (_: string, { request }: { request: SamplerRequest }): Promise<SamplerReply> => {
    if (request.kind === "view") return { state: latest, result: { kind: "current" } };
    if (request.kind === "plan") {
      plans.push({ stamp: request.target.stamp, action: request.action });
      return { state: latest, result: { kind: "planned", ticket: "1", affectedNotes, recipe: latest.recipe } };
    }
    if (request.kind !== "apply") throw Error("Unexpected request");
    latest = applied.shift()!;
    return { state: latest, result: { kind: "applied", view } };
  });
  const { result } = renderHook(() => useCuts(blockSound(initial)!, 1, useSamplerCommands(1), m => errors.push(m), false), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(ProjectContext.Provider, { value: context }, children),
  });
  return { plans, errors, result, send: result.current.act, settle: async () => { await queue.flush(); },
    undo: (snapshot: SamplerView) => queue.enqueue(async () => { latest = snapshot; }) };
}

it("adds two quick marks to successive accepted maps without requiring a React render", async () => {
  const q = setup(state([0], 1), [state([0, 12000], 2), state([0, 6000, 12000], 3)]);
  await act(async () => {
    q.send({ type: "cut", frame: 12000 });
    q.send({ type: "cut", frame: 6000 });
    await q.settle();
  });
  expect(q.plans).toEqual([
    { stamp: source + ":1", action: { kind: "recut", starts: [0, 12000] } },
    { stamp: source + ":2", action: { kind: "recut", starts: [0, 6000, 12000] } },
  ]);
});

it("applies two quick arrows as two relative steps on the same slice id", async () => {
  const moved = state([0, 12000], 2);
  moved.recipe!.slices[1].trigger = 18000;
  const q = setup(state([0, 12000], 1), [moved, state([0, 12000], 3)]);
  await act(async () => {
    for (let i = 0; i < 2; i++) q.send({ type: "key", focus: "flag", key: "ArrowRight" }, "12000");
    await q.settle();
  });
  expect(q.plans.map(p => p.action)).toEqual([
    { kind: "triggers", frames: [0, 18000] }, { kind: "triggers", frames: [0, 24000] },
  ]);
});

it("a click behind Undo uses its restored map", async () => {
  const q = setup(state([0, 12000], 1), [state([0, 6000], 3)]);
  await act(async () => {
    void q.undo(state([0], 2));
    q.send({ type: "cut", frame: 6000 });
    await q.settle();
  });
  expect(q.plans).toEqual([{ stamp: source + ":2", action: { kind: "recut", starts: [0, 6000] } }]);
});

it.each([state([0], 2), state([0, 12000], 5, "0:9007199254740993"), state([0, 12000], 1, "0:9007199254740992:5"), state([0, 12000], 2, "0:9007199254740993:6"),
  state([0, 12000], 1, "1:9007199254740993:5")])("refuses a lost slice or changed source once", async after => {
  const q = setup(state([0, 12000], 1));
  await act(async () => {
    void q.undo(after);
    q.send({ type: "join" }, "12000");
    await q.settle();
  });
  expect(q.plans).toEqual([]);
  expect(q.errors).toHaveLength(1);
});

it("a pending question ends the turn without letting another press replace its ticket", async () => {
  const q = setup(state([0], 1), [], 1);
  await act(async () => {
    q.send({ type: "cut", frame: 12000 });
    q.send({ type: "cut", frame: 6000 });
    await q.settle();
  });
  expect(q.plans).toHaveLength(1);
  expect(q.result.current.busy).toBe(true);
  await act(async () => { await q.result.current.act({ type: "cut", frame: 9000 }); });
  expect(q.plans).toHaveLength(1);
});

it("a late refusal after the editor gave up its edit cannot report into another window", async () => {
  const errors = vi.fn();
  let resolve!: (reply: SamplerReply) => void;
  const waiting = new Promise<SamplerReply>(done => { resolve = done; });
  const send = vi.fn(() => waiting);
  const { result, unmount } = renderHook(() => useCuts(blockSound(state([0], 1))!, 1, send, errors, false));
  let done: Promise<void> | undefined;
  act(() => { done = result.current.act({ type: "cut", frame: 6000 }); });
  expect(send).toHaveBeenCalledOnce();
  unmount();
  resolve({ state: null, result: { kind: "refused", message: "Too late" } });
  await done;
  expect(errors).not.toHaveBeenCalled();
});

function heldCuts() {
  const calls: Array<Extract<Parameters<ReturnType<typeof useSamplerCommands>>[0], { kind: "edit" }>> = [];
  const release: Array<() => void> = [];
  const send: ReturnType<typeof useSamplerCommands> = request => {
    if (request.kind !== "edit") throw Error("unexpected decision");
    calls.push(request);
    return new Promise(resolve => release.push(() => resolve(null)));
  };
  const editor = renderHook(({ owner, version }) => useCuts(blockSound(state([0, 12000], version, owner))!, 1, send, vi.fn(), false),
    { initialProps: { owner: source, version: 1 } });
  const start = (frame: number) => { act(() => { void editor.result.current.act({ type: "timing", frame }, "12000"); }); };
  return { ...editor, calls, release, start };
}

it("settling the previous edit cannot remove the latest released overlay", async () => {
  const q = heldCuts();
  q.start(13000);
  q.start(14000);
  await act(async () => q.release[0]());
  expect(q.result.current.waiting.map(w => w.gesture)).toEqual([{ type: "timing", frame: 14000 }]);
  await act(async () => q.release[1]());
  expect(q.result.current.waiting).toHaveLength(0);
});

it("opening a question immediately retires the released overlay", async () => {
  const q = heldCuts();
  q.start(13000);
  expect(q.result.current.waiting).toHaveLength(1);
  const edit = q.calls[0];
  act(() => edit.ask!(edit.target, { kind: "recut", starts: [0] }, "question", 1));
  expect(q.result.current.waiting).toHaveLength(0);
  expect(q.result.current.busy).toBe(true);
  await act(async () => q.release[0]());
});

it("a newer stamp for the same source keeps a pending timing move", async () => {
  const q = heldCuts();
  q.start(13000);
  q.rerender({ owner: source, version: 2 });
  expect(q.result.current.picture.slices[1].trigger).toBe(13000);
  await act(async () => q.release[0]());
});

it("a relink in the same editor drops pending gestures and their overlays", async () => {
  const q = heldCuts();
  q.start(13000);
  q.rerender({ owner: "0:9007199254740993:6", version: 1 });
  expect(q.calls[0].current!()).toBe(false);
  expect(q.result.current.waiting).toHaveLength(0);
  await act(async () => q.release[0]());
});
