import { describe, expect, it, vi } from "vitest";
import type { DelayReply, StageDelay, TrackDelay } from "../api/generated/contract";
import { trackPendingInput } from "../project/pending";
import { bindMixerSnapshot } from "./mixerBinding";
import { delayReader, explainDelay } from "./mixerDelay";

function binding(bypass = false, removed = false) {
  return bindMixerSnapshot({
    generation: 1, revision: 3, effects: [], sources: [], unsupported: {}, routeInputs: null,
    mixer: {
      mode: "routed", sends: [], sidechains: [], sources: [], nextTrackId: 3, nextInsertId: 7, nextSendId: 1,
      tracks: ["Master", "808", "Vox"].map((name, id) => ({
        id, name, output: id ? 0 : null, level: { db: 0 }, pan: 0, solo: false, mute: false,
        inserts: removed && id === 1 ? [] : [["limiter"], ["saturation", "eq"], ["drive", "comp", "limiter"]][id].map((device, i) => ({
          id: [1, 2, 4][id] + i, device, params: [], preset: null, bypass: bypass && id === 1, seed: "0",
        })),
      })),
    },
  });
}

function stage(insert: number, effectFrames: number): StageDelay {
  return { insert, effectFrames, waitFrames: 0, arrivalFrames: 0, critical: true, detectors: [] };
}
function row(track: number, ...stages: StageDelay[]): TrackDelay {
  const effectFrames = stages.reduce((n, stage) => n + stage.effectFrames, 0);
  return { track, stages, effectFrames, stageWaitFrames: 0, inputFrames: 0, outputFrames: effectFrames, critical: true, inputs: [] };
}
function input(main: number, arrivalFrames: number, waitFrames = 0) {
  return { source: { main }, arrivalFrames, waitFrames, critical: !waitFrames };
}
function report(frames = 96, master = 144): DelayReply {
  const end = row(0, stage(1, master));
  end.inputs = [input(1, frames), input(2, 0, frames)];
  return {
    generation: 1, sampleRate: 48000,
    delay: { masterFrames: frames + master, tracks: [row(1, stage(2, frames), stage(3, 0)), row(2), end] },
  };
}

describe("Delay of the mix", () => {
  it("adds the deciding effects in playback order, omitting zero-time EQ", () => {
    const path = explainDelay(binding(), report())!;
    expect(path.total).toBe("5.0 ms");
    expect(path.lines.map(l => [l.label, l.time])).toEqual([["808 · Saturation", "2.0 ms"], ["Master · Limiter", "3.0 ms"]]);
    expect(path.notes).toEqual(["The other tracks wait for 808."]);
  });

  it("names the other equal path once without adding its time or claiming anyone waits", () => {
    const reply = report();
    reply.delay.tracks[1] = row(2, stage(4, 96));
    reply.delay.tracks[2].inputs[1] = input(2, 96);
    const path = explainDelay(binding(), reply)!;
    expect(path.lines.map(l => l.label)).toEqual(["808 · Saturation", "Master · Limiter"]);
    expect(path.notes).toEqual(["Vox takes just as long."]);
  });

  it("follows a send without counting the same track twice or inventing a wait", () => {
    const reply = report(49, 0);
    const send = { source: { send: { id: 1, from: 1 } }, arrivalFrames: 49, waitFrames: 0, critical: true };
    reply.delay.tracks[2].inputs = [send, input(1, 49)];
    const path = explainDelay(binding(), reply)!;
    expect(path.lines.map(l => l.label)).toEqual(["808 · Saturation"]);
    expect(path.notes).toEqual([]);
  });

  it("takes a late side input instead of the earlier program and keeps subsequent effects", () => {
    const reply = report();
    const comp = { ...stage(5, 0), arrivalFrames: 40, waitFrames: 56,
      detectors: [{ from: 1, pre: true, arrivalFrames: 96, waitFrames: 0, critical: true }] };
    reply.delay.tracks[1] = row(2, { ...stage(4, 40), critical: false }, comp, stage(6, 144));
    reply.delay.tracks[2] = { ...row(0), inputs: [input(2, 240)] };
    const path = explainDelay(binding(), reply)!;
    expect(path.lines.map(l => l.label)).toEqual(["808 · Saturation", "Vox · Limiter"]);
    expect(path.notes).toEqual(["The other tracks wait for 808."]);
  });

  it("uses only one of two equally late side inputs and names the other", () => {
    const reply = report();
    reply.delay.tracks[1] = row(2, stage(4, 96));
    const detectors = [1, 2].map(from => ({ from, pre: true, arrivalFrames: 96, waitFrames: 0, critical: true }));
    reply.delay.tracks[2] = row(0, { ...stage(1, 144), waitFrames: 96, detectors });
    const path = explainDelay(binding(), reply)!;
    expect(path.lines.map(l => l.label)).toEqual(["808 · Saturation", "Master · Limiter"]);
    expect(path.notes).toEqual(["Vox takes just as long.", "The other tracks wait for 808."]);
  });

  it("retains the dry bypass delay and identifies the bypassed insert", () => {
    const path = explainDelay(binding(true), report(49, 0))!;
    expect(path.total).toBe("1.0 ms");
    expect(path.lines.map(l => l.label)).toEqual(["808 · Saturation (bypassed)"]);
  });

  it("hides silence and sub-threshold delay, rounds boundaries at the captured rate", () => {
    expect(explainDelay(binding(), report(0, 0))).toBeNull();
    expect(explainDelay(binding(), report(2, 0))).toBeNull();
    expect(explainDelay(binding(), { ...report(2, 0), sampleRate: 40000 })?.total).toBe("0.1 ms");
    const path = explainDelay(binding(), { ...report(49, 49), sampleRate: 96000 })!;
    expect(path.lines.map(l => l.time)).toEqual(["0.5 ms", "0.5 ms"]);
    const edge = explainDelay(binding(), { ...report(3, 3), sampleRate: 44100 })!;
    expect(edge.total).toBe("0.1 ms");
    expect(edge.lines.map(l => l.time)).toEqual(["0.1 ms", "0.0 ms"]);
  });

  it("keeps a valid path through a revision but rejects another project or a removed slot", () => {
    const current = binding();
    expect(explainDelay({ ...current, stamp: { generation: 1, revision: 4 } }, report())?.total).toBe("5.0 ms");
    expect(explainDelay(binding(), { ...report(), generation: 2 })).toBeNull();
    expect(explainDelay(binding(false, true), report())).toBeNull();
  });

  it("starts the latest read when a stale reply arrives without any gesture", async () => {
    let finish!: (value: DelayReply) => void;
    const first = new Promise<DelayReply>(resolve => { finish = resolve; });
    const read = vi.fn().mockReturnValueOnce(first).mockResolvedValue(report(0, 0));
    const request = delayReader(read);
    const old = vi.fn(), current = vi.fn();
    const stop = request(old);
    stop();
    const last = request(current);
    expect(read).toHaveBeenCalledTimes(1);
    finish(report());
    await vi.waitFor(() => expect(current).toHaveBeenCalledWith(report(0, 0)));
    expect(read).toHaveBeenCalledTimes(2);
    expect(old).not.toHaveBeenCalled();
    last();
  });

  it("coalesces reads across remounts, defers during gestures, and retires stale replies", async () => {
    const resolve: ((value: DelayReply) => void)[] = [];
    const read = vi.fn(() => new Promise<DelayReply>(done => resolve.push(done)));
    const request = delayReader(read);
    const old = vi.fn(), current = vi.fn();
    const stop = request(old);
    stop();
    request(old)();
    const last = request(current);
    expect(read).toHaveBeenCalledTimes(1);
    const gesture = {};
    trackPendingInput(gesture, true);
    try {
      resolve[0](report());
      await Promise.resolve();
      await Promise.resolve();
      expect(old).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(1);
    } finally { trackPendingInput(gesture, false); }
    expect(read).toHaveBeenCalledTimes(2);
    resolve[1](report(0, 0));
    await vi.waitFor(() => expect(current).toHaveBeenCalledWith(report(0, 0)));
    last();
  });
});
