import { expect, it, vi } from "vitest";
import { beginProjectTransition } from "../project/pending";
import { projectGeneration } from "../project/replacement";
import { RecordingEnd, RecordPresses } from "./recordingEnd";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

it("a refused settle cannot publish its view or leave a restart waiting for the timer", async () => {
  vi.useFakeTimers();
  try {
    invoke.mockResolvedValueOnce({ generation: 1, revision: 3 }).mockResolvedValueOnce({
      status: "refused", reason: "pendingRecording", message: "private poll detail",
      state: { view: { recording: false } }, settlement: { recordingDisarmed: false, waiting: true },
    });
    const end = new RecordingEnd();
    await expect(end.finish()).rejects.toThrow(Error);
    await end.waitForSent();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("presses held across nested transitions alternate from the last requested state", async () => {
  const presses = new RecordPresses();
  const origin = { generation: 1, replacements: projectGeneration() };
  const sent: boolean[] = [];
  const send = async (on: boolean) => { sent.push(on); return true; };
  const finish = beginProjectTransition();
  const first = presses.toggle(origin, false, send);
  const second = presses.toggle(origin, false, send);
  finish();
  const next = beginProjectTransition();
  await Promise.resolve();
  await Promise.resolve();
  expect(sent).toEqual([]);
  next();
  await Promise.all([first, second]);
  expect(sent).toEqual([true, false]);
  await presses.toggle(origin, true, send);
  expect(sent).toEqual([true, false, false]);
});
