import { expect, it } from "vitest";
import { automationOrder, type AutomationClip } from "./order";
import { hitClip, projectClips, viewport } from "../viewport";
import { clipAtDrawCell } from "../drawCursor";

const sweep = (id: number, priority: number, startTick = 0, track = 1): AutomationClip => ({
  id, track, startTick, name: String(id), muted: false, content: {
    type: "automation", target: { type: "channelPan", channel: 1 }, priority, lengthTicks: 960, offsetTick: 0, pointCount: 2,
  },
});
const tracks = [1, 2].map(id => ({ id, name: "Lane", color: 0, mute: false }));

it("reads the highest sounding layer across tracks, excluding empty, muted and touching clips", () => {
  const selected = sweep(4, 20);
  const empty = sweep(6, 70);
  empty.content.pointCount = 0;
  const clips = [sweep(1, 10), selected, sweep(2, 30, 240, 2), sweep(3, 60, 960), { ...sweep(5, 80), muted: true }, empty];
  expect(automationOrder({ clips, tracks }, [selected])).toMatchObject({ front: true, back: true, status: "Behind 2" });
  expect(automationOrder({ clips, tracks: [tracks[0], { ...tracks[1], mute: true }] }, [selected]))
    .toMatchObject({ front: false, back: true, status: "In front" });
  expect(automationOrder({ clips, tracks }, [clips[0], selected, clips[2], clips[3]])).toMatchObject({ front: false, back: false });
});

it("shares paint order with both pointer and draw cursor and leaves other targets in their slots", () => {
  const other = sweep(2, 50);
  other.content.target = { type: "channelVolume", channel: 1 };
  const page = { clips: [sweep(1, 40), other, sweep(3, 70, 0, 2), sweep(4, 20), sweep(5, 5, 960)], tracks, audioAssets: [] };
  const { clips, lanes } = projectClips(page, 120);
  expect(clips.map(c => c.id)).toEqual([4, 2, 3, 1, 5]);
  expect(page.clips.map(c => c.id)).toEqual([1, 2, 3, 4, 5]);
  expect(hitClip(lanes[0], 24, 35, viewport(800, 200, 0, 0, 192, 3840))?.clip).toBe(clips[3]);
  expect(clipAtDrawCell(lanes[0], { trackIndex: 0, tick: 480 })?.id).toBe(1);
});
