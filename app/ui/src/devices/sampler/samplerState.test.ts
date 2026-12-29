import { expect, it } from "vitest";
import type { SamplerView } from "../../api/sampler";
import { nextSamplerState, type SamplerState } from "./samplerState";

const view: SamplerView = {
  channel: 1, name: "Kit", bpm: 120, beats: 4, unit: 4, rate: 48000, pattern: 0, revision: "0", quarantined: false,
  trim: { stamp: "7", frames: 48000, start: 0.1, end: 0.9, undo: null }, recipe: null,
};
const identity = "current";
const previous: SamplerState = { identity, order: 2, view };
const edited = { ...view, trim: { ...view.trim, stamp: "8", end: 0.75 } };

it.each(["edit", "apply"] as const)("%s supersedes reads issued while it was in flight", kind => {
  const accepted = nextSamplerState(previous, identity, { identity, kind, issued: 1, received: 4, answer: { state: edited } });
  expect(accepted?.view).toBe(edited);
  const read = { identity, kind: "view" as const, issued: 3, received: 5, answer: { state: view } };
  expect(nextSamplerState(accepted, identity, read)).toBe(accepted);
  expect(nextSamplerState(accepted, identity, { ...read, answer: "failed" })).toBe(accepted);
  expect(nextSamplerState(accepted, identity, { ...read, issued: 6, received: 7 })?.view).toBe(view);
});

it("ignores an older read even if it is the last reply or a failure", () => {
  const old = { identity, kind: "view" as const, issued: 1, received: 3 };
  expect(nextSamplerState(previous, identity, { ...old, answer: { state: edited } })).toBe(previous);
  expect(nextSamplerState(previous, identity, { ...old, answer: "failed" })).toBe(previous);
});

it("only a failed view locks the trim, and a later view restores it", () => {
  const failure = { identity, issued: 3, received: 4, answer: "failed" as const };
  for (const kind of ["peaks", "edit", "apply"] as const) {
    expect(nextSamplerState(previous, identity, { ...failure, kind })).toBe(previous);
    expect(nextSamplerState(previous, identity, { ...failure, kind, answer: { state: null } })).toBe(previous);
  }
  const locked = nextSamplerState(previous, identity, { ...failure, kind: "view" });
  expect(locked?.view).toBeNull();
  expect(nextSamplerState(locked, identity, { identity, kind: "view", issued: 5, received: 6, answer: { state: view } })?.view).toBe(view);
});

it("a late reply or failure for a replaced source cannot win, even before its first view", () => {
  const stale = { identity: "old", issued: 3, received: 4 };
  for (const before of [null, previous]) {
    expect(nextSamplerState(before, identity, { ...stale, kind: "apply", answer: { state: edited } })).toBe(before);
    expect(nextSamplerState(before, identity, { ...stale, kind: "view", answer: "failed" })).toBe(before);
  }
  expect(nextSamplerState({ ...previous, identity: "old" }, identity,
    { identity, kind: "view", issued: 5, received: 6, answer: { state: edited } })?.view).toBe(edited);
});
