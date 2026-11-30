import { describe, expect, it, vi } from "vitest";
import type { MixerInsertMeterCapture, MixerInsertMeterRequest } from "../api/mixerMeter";
import { openMixerInsertMeter } from "./mixerInsertMeter";

const target = { generation: 9, revision: 11, track: 2, insert: 8 };

function capture({ generation, revision, track, insert, lease }: MixerInsertMeterRequest, frames = 64n): MixerInsertMeterCapture {
  return { generation, revision, track, insert, lease, frames, mixRevision: 12n, before: [0.2, 0.1], after: [0.1, 0.05] };
}

describe("insert meter reader", () => {
  it("expires when the block stops advancing and clears an unavailable result", async () => {
    let time = 0;
    let frames = 64n;
    let available = true;
    const request = vi.fn(async (selection: MixerInsertMeterRequest) =>
      available ? capture(selection, frames) : null);
    const meter = openMixerInsertMeter(target, request, () => time);
    await meter.poll();
    expect(meter.read()?.frames).toBe(64n);
    time = 249;
    await meter.poll();
    expect(meter.read()?.frames).toBe(64n);
    time = 250;
    expect(meter.read()).toBeNull();
    frames = 128n;
    await meter.poll();
    expect(meter.read()?.frames).toBe(128n);
    available = false;
    await meter.poll();
    expect(meter.read()).toBeNull();
    await meter.close();
  });

  it("ignores a late capture and cancels only the retired lease after its poll", async () => {
    let finishFirst!: (value: MixerInsertMeterCapture) => void;
    const firstReply = new Promise<MixerInsertMeterCapture>((resolve) => { finishFirst = resolve; });
    const request = vi.fn(async (selection: MixerInsertMeterRequest) => selection.active ? capture(selection) : null)
      .mockReturnValueOnce(firstReply);
    const first = openMixerInsertMeter(target, request);
    const pending = first.poll();
    expect(first.poll()).toBeNull();
    const close = first.close();
    expect(first.read()).toBeNull();
    const reopened = openMixerInsertMeter(target, request);
    await reopened.poll();
    const [old, current] = request.mock.calls.map(([selection]) => selection);
    expect(current.lease).toBeGreaterThan(old.lease);
    finishFirst(capture(old));
    await pending;
    await close;
    expect(first.read()).toBeNull();
    expect(first.poll()).toBeNull();
    expect(reopened.read()?.lease).toBe(current.lease);
    expect(request.mock.calls[2][0]).toEqual({ ...old, active: false });
    await first.close();
    expect(request).toHaveBeenCalledTimes(3);
    await reopened.close();
  });
});
