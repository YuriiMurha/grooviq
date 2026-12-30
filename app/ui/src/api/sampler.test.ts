import { describe, expect, it, vi } from "vitest";
import { project } from "../test/fakeEngine";
import { ProjectCommandQueue } from "../project/pending";
import { analyseSampler, decideSampler, requestSampler, samplerTarget, type SamplerReply, type SamplerRequest } from "./sampler";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const target = { channel: 2, stamp: "1:2:3:4" };
const ticket = "18446744073709551615";
const ready: SamplerReply = { state: null, result: { kind: "analysisReady", ticket } };

describe("sampler requests", () => {
  it("rejects unsafe owner identities and invalid keys before a preview can replace another", () => {
    for (const generation of [-1, 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => requestSampler({ kind: "view", channel: 1, generation })).toThrow();
    }
    for (const channel of [-1, 1.5, 2 ** 32, NaN]) {
      expect(() => requestSampler({ kind: "peaks", target: { ...target, channel }, start: 0, end: 64, bins: 8 })).toThrow();
    }
    for (const key of [-1, 1.5, 128, NaN]) {
      expect(() => requestSampler({ kind: "preview", target, repeat: false, sound: { kind: "originalKey", key } })).toThrow();
    }
  });

  it("keeps the trim stamp opaque when deriving the next edit target", () => {
    const stamp = "7:18446744073709551615:90:191";
    expect(samplerTarget({ channel: 8, name: "Loop", trim: { stamp, start: 0, end: 1, frames: 123, undo: null },
      rate: 48000, quarantined: false, recipe: null, pattern: 1, revision: "77", bpm: 120, beats: 4, unit: 4 }))
      .toEqual({ channel: 8, stamp });
  });

  it.each(["before", "after"])("invalidates the exact ticket on abort %s the ticket arrives", async phase => {
    const abort = new AbortController();
    const requests: SamplerRequest[] = [];
    let finish!: (value: SamplerReply) => void;
    const pending = new Promise<SamplerReply>(resolve => { finish = resolve; });
    invoke.mockImplementation((_: string, { request }: { request: SamplerRequest }) => {
      requests.push(request);
      if (request.kind === "cancelAnalysis") return Promise.resolve();
      if (phase === "after" && request.kind === "prepareAnalysis") return Promise.resolve(ready);
      return pending;
    });
    const job = analyseSampler(target, false, abort.signal);
    await Promise.resolve();
    abort.abort();
    finish(ready);
    await expect(job).rejects.toMatchObject({ name: "AbortError" });
    expect(requests.map(r => r.kind)).toEqual(phase === "before"
      ? ["prepareAnalysis", "cancelAnalysis"] : ["prepareAnalysis", "analyse", "cancelAnalysis"]);
    expect(requests.at(-1)).toEqual({ kind: "cancelAnalysis", ticket, target });
  });
});

it.each(["apply", "write"] as const)("publishes an accepted %s before the next queued edit, even without note changes", async kind => {
  const queue = new ProjectCommandQueue();
  const original = project([]);
  const changed = { ...original, dirty: true, projectCanUndo: true };
  let shown = original;
  const reply: SamplerReply = { state: null, result: { kind: "applied", view: changed } };
  invoke.mockResolvedValueOnce(reply);
  const pending = decideSampler({ kind, target, ticket, decision: "apply" }, {
    stamp: () => ({ generation: 0, replacements: 0 }),
    acceptedView: () => shown,
    runFor: (at, command) => queue.enqueue(async () => {
      shown = await command(at.generation);
      return true;
    }),
  });
  const next = queue.enqueue(async () => shown);
  expect(await pending).toBe(reply);
  expect(await next).toBe(changed);
});

it("reports a refused decision in the window and a failed call in the queue, each once", async () => {
  const view = project([]);
  const reports: string[] = [];
  const refusal: SamplerReply = { state: null, result: { kind: "refused", message: "Notes changed" } };
  invoke.mockResolvedValueOnce(refusal).mockRejectedValueOnce(new Error("Offline"));
  const decide = () => decideSampler({ kind: "apply", target, ticket, decision: "apply" }, {
    stamp: () => ({ generation: 0, replacements: 0 }),
    acceptedView: () => view,
    runFor: async (at, command) => {
      try {
        expect(await command(at.generation)).toBe(view);
        return true;
      } catch (error) {
        reports.push(String(error));
        return false;
      }
    },
  });
  const reply = await decide();
  if (reply?.result.kind === "refused") reports.push(reply.result.message);
  expect(reply).toBe(refusal);
  expect(reports).toEqual(["Notes changed"]);
  expect(await decide()).toBeNull();
  expect(reports).toEqual(["Notes changed", "Error: Offline"]);
});
