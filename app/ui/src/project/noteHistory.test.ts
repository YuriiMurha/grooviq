import { getEventListeners } from "node:events";
import { hasPendingInput } from "./pending";
import { afterEach, describe, expect, it } from "vitest";
import type { NotesAck } from "../api/notes";
import type { NotesCommand } from "../roll/commitQueue";
import { releaseDetachedDrags, historyDragActive, setRollHistory, stepNotesHistory, trackDrags } from "./noteHistory";

const ACK = { revision: 3, reload: true } as NotesAck;
const pointer = (type: string, pointerId: number) => Object.assign(new Event(type), { pointerId });
const mouseDown = (pointerId: number) => Object.assign(pointer("pointerdown", pointerId),
  { button: 0, pointerType: "mouse", isPrimary: true });
const nativeDrag = (type: "dragstart" | "dragend") => Object.defineProperty(new Event(type, { cancelable: true }),
  "isTrusted", { value: true });
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

for (const end of ["pointerup", "pointercancel", "blur", "pointerdown"]) {
  it(`a moved press stops blocking the history action on ${end}`, () => {
    const win = new EventTarget() as unknown as Window;
    cleanups.push(trackDrags(win));
    win.dispatchEvent(mouseDown(1));
    expect(hasPendingInput()).toBe(false);
    win.dispatchEvent(Object.assign(pointer("pointermove", 1), { buttons: 1 }));
    expect(hasPendingInput()).toBe(true);
    win.dispatchEvent(pointer(end, 1));
    expect(hasPendingInput()).toBe(false);
  });
}

describe("note history", () => {
  it("undo_is_ignored_during_a_drag_and_goes_through_the_open_roll", async () => {
    const win = new EventTarget() as unknown as Window;
    cleanups.push(trackDrags(win));
    const queued: NotesCommand[] = [];
    cleanups.push(setRollHistory({ run: (c) => queued.push(c) }));
    const adopted: NotesAck[] = [];
    const command = () => Promise.resolve(ACK);

    win.dispatchEvent(pointer("pointerdown", 1));
    expect(stepNotesHistory(command, (a) => adopted.push(a), () => {})).toBe(false);
    win.dispatchEvent(pointer("pointerup", 1));
    expect(stepNotesHistory(command, (a) => adopted.push(a), () => {})).toBe(true);
    // The roll's queue runs it (and keeps the view): nothing is adopted here.
    expect(queued).toEqual([command]);
    await flush();
    expect(adopted).toEqual([]);

    // A cancelled pointer and a lost window end the drag too.
    win.dispatchEvent(pointer("pointerdown", 2));
    win.dispatchEvent(pointer("pointercancel", 2));
    win.dispatchEvent(pointer("pointerdown", 3));
    win.dispatchEvent(new Event("blur"));
    expect(stepNotesHistory(command, () => {}, () => {})).toBe(true);
  });

  it("keeps history blocked until the trusted native drag ends and preserves other pressed pointers", () => {
    const target = new EventTarget();
    cleanups.push(trackDrags(target as unknown as Window));
    target.dispatchEvent(mouseDown(1));
    target.dispatchEvent(nativeDrag("dragstart"));
    target.dispatchEvent(pointer("pointercancel", 1));
    expect(historyDragActive()).toBe(true);
    target.dispatchEvent(new Event("dragend"));
    expect(historyDragActive()).toBe(true);

    target.dispatchEvent(pointer("pointerdown", 2));
    target.dispatchEvent(nativeDrag("dragend"));
    expect(historyDragActive()).toBe(true);
    target.dispatchEvent(pointer("pointerup", 2));
    expect(historyDragActive()).toBe(false);
  });

  it("does not retire a newer press with the same pointer ID or take over a prevented drag", () => {
    const target = new EventTarget();
    cleanups.push(trackDrags(target as unknown as Window));
    target.dispatchEvent(mouseDown(1));
    target.dispatchEvent(nativeDrag("dragstart"));
    target.dispatchEvent(mouseDown(1));
    target.dispatchEvent(nativeDrag("dragend"));
    expect(historyDragActive()).toBe(true);

    const prevented = nativeDrag("dragstart");
    prevented.preventDefault();
    target.dispatchEvent(prevented);
    target.dispatchEvent(pointer("pointercancel", 1));
    expect(historyDragActive()).toBe(false);
  });

  it.each([
    { source: "touch", pointerType: "touch", isPrimary: true, button: 0, trusted: true },
    { source: "non-primary mouse", pointerType: "mouse", isPrimary: false, button: 0, trusted: true },
    { source: "secondary mouse button", pointerType: "mouse", isPrimary: true, button: 2, trusted: true },
    { source: "scripted drag", pointerType: "mouse", isPrimary: true, button: 0, trusted: false },
  ])("retires an ordinary pointer cancellation for $source", ({ pointerType, isPrimary, button, trusted }) => {
    const target = new EventTarget();
    cleanups.push(trackDrags(target as unknown as Window));
    target.dispatchEvent(Object.assign(pointer("pointerdown", 1), { pointerType, isPrimary, button }));
    expect(historyDragActive()).toBe(true);
    target.dispatchEvent(trusted ? nativeDrag("dragstart") : new Event("dragstart"));
    target.dispatchEvent(pointer("pointercancel", 1));
    expect(historyDragActive()).toBe(false);
  });

  it("with_the_roll_closed_the_view_is_adopted_and_a_refusal_shown", async () => {
    const adopted: NotesAck[] = [];
    const failed: unknown[] = [];
    stepNotesHistory(() => Promise.resolve(ACK), (a) => adopted.push(a), (e) => failed.push(e));
    stepNotesHistory(() => Promise.resolve(null), (a) => adopted.push(a), (e) => failed.push(e));
    stepNotesHistory(() => Promise.reject("full"), (a) => adopted.push(a), (e) => failed.push(e));
    await flush();
    expect(adopted).toEqual([ACK]);
    expect(failed).toEqual(["full"]);
    // A roll that unmounted no longer takes them.
    const queued: NotesCommand[] = [];
    setRollHistory({ run: (c) => queued.push(c) })();
    stepNotesHistory(() => Promise.resolve(ACK), (a) => adopted.push(a), () => {});
    await flush();
    expect(queued).toEqual([]);
    expect(adopted).toHaveLength(2);
  });
});

it("a failed editor releases its detached drag without unblocking another surface", () => {
  const target = Object.assign(new EventTarget(), { isConnected: true });
  cleanups.push(trackDrags(target as unknown as Window));
  target.dispatchEvent(mouseDown(1));
  target.dispatchEvent(nativeDrag("dragstart"));
  target.dispatchEvent(Object.assign(pointer("pointermove", 1), { buttons: 1 }));
  const other = Object.assign(new EventTarget(), { isConnected: true });
  target.dispatchEvent(Object.defineProperty(pointer("pointerdown", 2), "target", { value: other }));
  expect(hasPendingInput()).toBe(true);
  releaseDetachedDrags();
  expect(hasPendingInput()).toBe(true);
  expect(getEventListeners(target, "dragend")).toHaveLength(1);
  target.isConnected = false;
  releaseDetachedDrags();
  expect(getEventListeners(target, "dragend")).toHaveLength(0);
  expect(hasPendingInput()).toBe(false);
  expect(historyDragActive()).toBe(true);
  target.dispatchEvent(pointer("pointerup", 2));
  expect(historyDragActive()).toBe(false);
});

it("after unregistering, the old window cannot take the next window's detached drag", () => {
  const stop = trackDrags(new EventTarget() as unknown as Window);
  stop();
  const next = Object.assign(new EventTarget(), { isConnected: true });
  cleanups.push(trackDrags(next as unknown as Window));
  next.dispatchEvent(mouseDown(3));
  next.dispatchEvent(nativeDrag("dragstart"));
  expect(getEventListeners(next, "dragend")).toHaveLength(1);
  next.isConnected = false;
  // A stale release would remove the shared press before its new owner can retire the drag.
  releaseDetachedDrags();
  expect(getEventListeners(next, "dragend")).toHaveLength(0);
  expect(historyDragActive()).toBe(false);
});
