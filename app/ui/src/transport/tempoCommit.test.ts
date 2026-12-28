import { expect, it, vi } from 'vitest';
import { TempoCommit } from './tempoCommit';
it('refusal permits retrying the identical tempo', async () => {
  const state = new TempoCommit(120);
  await state.send(130, async () => false);
  let calls = 0;
  await state.send(130, async () => { calls++; return true; });
  expect(calls).toBe(1); expect(state.target).toBe(130);
});
it('late refusal cannot roll back a newer accepted target', async () => {
  const state = new TempoCommit(120);
  let refuse!: (ok: boolean) => void;
  const old = state.send(130, () => new Promise(resolve => { refuse = resolve; }));
  await state.send(140, async () => true);
  refuse(false); await old;
  expect(state.target).toBe(140);
});
it('replacement invalidates old replies and unchanged tempo sends nothing', async () => {
  const state = new TempoCommit(120);
  let accept!: (ok: boolean) => void;
  const old = state.send(130, () => new Promise(resolve => { accept = resolve; }));
  state.reset(100); accept(true); await old;
  expect(state.target).toBe(100);
  await state.send(100, async () => { throw new Error('unchanged'); });
});

function gesture() {
  const commit = vi.fn<(bpm: number) => Promise<boolean>>().mockResolvedValue(true);
  const live = vi.fn<(bpm: number | null) => Promise<boolean>>().mockResolvedValue(true);
  const shown = vi.fn();
  const state = new TempoCommit(120, shown);
  return { state, commit, live, shown, commands: { live, commit } };
}

it("previews only while dragging and commits once on release", async () => {
  const { state, commands, commit, live, shown } = gesture();
  state.preview(122, commands);
  state.preview(125, commands);
  expect(shown).toHaveBeenLastCalledWith(125);
  expect(commit).not.toHaveBeenCalled();
  expect(live).toHaveBeenCalledWith(122);
  await state.finish();
  await state.finish();
  expect(commit.mock.calls).toEqual([[125]]);
  expect(state.target).toBe(125);
  expect(shown).toHaveBeenLastCalledWith(null);
});

it("coalesces slow previews and drops unsent movement on cancellation", async () => {
  const { state, commands, commit, live } = gesture();
  let release!: () => void;
  live.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(true); }));
  state.preview(121, commands);
  state.preview(122, commands);
  state.preview(123, commands);
  expect(live.mock.calls).toEqual([[121]]);
  state.cancel();
  release();
  await state.finish();
  expect(live.mock.calls).toEqual([[121], [null]]);
  expect(commit).not.toHaveBeenCalled();
  expect(state.target).toBe(120);
});

it("a wheel turn settles 300 ms after the last input, cancellation disarms the timer", async () => {
  vi.useFakeTimers();
  try {
    const { state, commands, commit, live } = gesture();
    state.preview(121, commands, true);
    await vi.advanceTimersByTimeAsync(290);
    state.preview(122, commands, true);
    await vi.advanceTimersByTimeAsync(299);
    expect(commit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(commit.mock.calls).toEqual([[122]]);
    state.preview(124, commands, true);
    state.cancel();
    await vi.advanceTimersByTimeAsync(301);
    expect(live).toHaveBeenLastCalledWith(null);
    expect(commit).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("returning to the original tempo and a refused release put the engine back", async () => {
  const { state, commands, commit, live } = gesture();
  state.preview(128, commands);
  state.preview(120, commands);
  await state.finish();
  expect(commit).not.toHaveBeenCalled();
  expect(live).toHaveBeenLastCalledWith(null);
  state.preview(128, commands);
  commit.mockResolvedValueOnce(false);
  await state.finish();
  expect(live).toHaveBeenLastCalledWith(null);
  expect(state.target).toBe(120);
});

it("a late refusal after replacement cannot restore into the new project", async () => {
  const { state, commands, commit, live } = gesture();
  let refuse!: () => void;
  commit.mockImplementationOnce(() => new Promise(resolve => { refuse = () => resolve(false); }));
  state.preview(128, commands);
  const result = state.finish();
  state.reset(95);
  refuse();
  await result;
  expect(live.mock.calls).toEqual([[128]]);
  expect(state.target).toBe(95);
});

it("a late preview cannot run again after release or overwrite a new gesture", async () => {
  const { state, commands, commit, live, shown } = gesture();
  let unblock!: () => void;
  live.mockImplementationOnce(() => new Promise(resolve => { unblock = () => resolve(true); }));
  state.preview(122, commands);
  state.preview(124, commands);
  const finished = state.finish();
  state.preview(125, commands);
  unblock();
  await finished;
  expect(live.mock.calls).toEqual([[122], [125]]);
  expect(commit.mock.calls).toEqual([[124]]);
  expect(shown).toHaveBeenLastCalledWith(125);
  state.cancel();
  expect(state.target).toBe(124);
});

it("a held preview drains just the latest unsent value", async () => {
  const { state, commands, live } = gesture();
  let unblock!: () => void;
  live.mockImplementationOnce(() => new Promise(resolve => { unblock = () => resolve(true); }));
  for (let bpm = 121; bpm <= 160; bpm++) state.preview(bpm, commands);
  unblock();
  await vi.waitFor(() => expect(live.mock.calls).toEqual([[121], [160]]));
  state.cancel();
});

it("a rejected commit frees the field to observe the next project tempo", async () => {
  const { state, commands, commit, live } = gesture();
  commit.mockRejectedValueOnce(new Error("command failed"));
  state.preview(135, commands);
  await state.finish();
  state.observe(103);
  expect(state.target).toBe(103);
  expect(live).toHaveBeenLastCalledWith(null);
});

it("a blocked session queue reads only the newest waiting preview and drops it on release", async () => {
  const { ProjectCommandQueue } = await import("../project/pending");
  const queue = new ProjectCommandQueue();
  const { state, live, commit } = gesture();
  const commands = {
    enqueue: (work: () => Promise<boolean>) => queue.enqueue(work, false),
    live,
    commit: (bpm: number) => queue.enqueue(() => commit(bpm)),
  };
  const block = () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    void queue.enqueue(() => held);
    return release;
  };
  const release = block();
  for (let bpm = 121; bpm <= 160; bpm++) state.preview(bpm, commands);
  expect(live).not.toHaveBeenCalled();
  release();
  await queue.flush();
  expect(live.mock.calls).toEqual([[160]]);
  const next = block();
  state.preview(165, commands);
  state.preview(170, commands);
  const done = state.finish();
  next();
  await done;
  await queue.flush();
  expect(live.mock.calls).toEqual([[160]]);
  expect(commit.mock.calls).toEqual([[170]]);
});
