import { expect, it, vi } from "vitest";
import { toneSwitch } from "./toneSwitch";

it("stops exactly once after a pending start, ignoring a late playing frame", async () => {
  let release!: () => void;
  const start = new Promise<void>(resolve => { release = resolve; });
  const calls: boolean[] = [];
  const show = vi.fn();
  const failed = vi.fn();
  const control = toneSwitch(async on => { calls.push(on); if (on) await start; }, show);
  await control.stop(failed);
  void control.toggle(failed);
  await Promise.resolve();
  const closing = control.stop(failed);
  void control.stop(failed);
  expect(calls).toEqual([true]);
  release();
  await closing;
  control.observe(true);
  await control.stop(failed);
  expect(calls).toEqual([true, false]);
  expect(show).toHaveBeenLastCalledWith(false);
});

it("respects guard stops and leaves a refused stop available for retry", async () => {
  const send = vi.fn<(on: boolean) => Promise<void>>().mockResolvedValue(undefined);
  const show = vi.fn();
  const failed = vi.fn();
  const control = toneSwitch(send, show);
  await control.toggle(failed);
  control.observe(false);
  await control.stop(failed);
  expect(send).toHaveBeenCalledTimes(1);
  await control.toggle(failed);
  send.mockRejectedValueOnce("busy");
  await control.stop(failed);
  expect(failed).toHaveBeenCalledWith("busy", false);
  expect(show).toHaveBeenLastCalledWith(true);
  await control.stop(failed);
  expect(send.mock.calls.map(([on]) => on)).toEqual([true, true, false, false]);
});
