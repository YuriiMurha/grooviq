import { expect, it, vi } from "vitest";
import { toneSwitch } from "./toneSwitch";

it("stops a tone inherited on the first frame just once and ignores later on frames", async () => {
  const send = vi.fn<(on: boolean) => Promise<void>>().mockResolvedValue(undefined);
  const failed = vi.fn();
  const show = vi.fn();
  const control = toneSwitch(send, show);
  await control.stop(failed); // Closing idle Settings sends no command.
  await control.observe(true, failed);
  await control.observe(true, failed);
  await control.stop(failed);
  expect(send.mock.calls).toEqual([[false]]);
  expect(show).not.toHaveBeenCalledWith(true);
  expect(failed).not.toHaveBeenCalled();

  const fresh = toneSwitch(send, show);
  await fresh.observe(false, failed);
  await fresh.observe(true, failed);
  expect(send.mock.calls).toEqual([[false]]);
});

it("offers another stop if the engine refused to stop the inherited tone", async () => {
  const send = vi.fn<(on: boolean) => Promise<void>>().mockRejectedValueOnce("busy").mockResolvedValue(undefined);
  const failed = vi.fn();
  const show = vi.fn();
  const control = toneSwitch(send, show);
  await control.observe(true, failed);
  expect(failed).toHaveBeenCalledWith("busy", false);
  expect(show).toHaveBeenLastCalledWith(true);
  await control.toggle(failed);
  expect(send.mock.calls).toEqual([[false], [false]]);
  expect(show).toHaveBeenLastCalledWith(false);
});

it("leaves a start from this page alone when the first frame arrives", async () => {
  let release!: () => void;
  const start = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async (on: boolean) => { if (on) await start; });
  const failed = vi.fn();
  const show = vi.fn();
  const control = toneSwitch(send, show);
  const starting = control.toggle(failed);
  await Promise.resolve();
  void control.observe(true, failed);
  release();
  await starting;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(send.mock.calls).toEqual([[true]]);
  expect(show).toHaveBeenLastCalledWith(true);
});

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
  void control.observe(false, failed);
  expect(show).toHaveBeenLastCalledWith(true);
  const closing = control.stop(failed);
  void control.stop(failed);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls).toEqual([true]);
  release();
  await closing;
  await control.observe(true, failed);
  await control.stop(failed);
  expect(calls).toEqual([true, false]);
  expect(show).toHaveBeenLastCalledWith(false);
});

it("keeps a queued stop in force when the earlier start is refused", async () => {
  let refuse!: (reason: string) => void;
  const start = new Promise<void>((_, reject) => { refuse = reject; });
  const send = vi.fn(async (on: boolean) => { if (on) await start; });
  const show = vi.fn();
  const failed = vi.fn();
  const control = toneSwitch(send, show);
  void control.toggle(failed);
  await Promise.resolve();
  const closing = control.stop(failed);
  refuse("busy");
  await closing;
  expect(send.mock.calls).toEqual([[true], [false]]);
  expect(show.mock.calls).toEqual([[true], [false]]);
  expect(failed).not.toHaveBeenCalled();
});

it("respects guard stops and leaves a refused stop available for retry", async () => {
  const send = vi.fn<(on: boolean) => Promise<void>>().mockResolvedValue(undefined);
  const show = vi.fn();
  const failed = vi.fn();
  const control = toneSwitch(send, show);
  await control.toggle(failed);
  await control.observe(false, failed);
  expect(show).toHaveBeenLastCalledWith(false);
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
