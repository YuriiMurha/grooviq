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
    .toMatchObject({ front: true, back: true, status: "In front" });
  expect(automationOrder({ clips, tracks }, clips)).toMatchObject({ front: false, back: false });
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

it("can order silent layers without calling a silent clip the winner", () => {
  const lower = sweep(1, 10);
  const upper = sweep(2, 20, 0, 2);
  for (const kind of ["empty", "muted", "muted track"]) {
    const peer = { ...upper, muted: kind === "muted", content: { ...upper.content, pointCount: kind === "empty" ? 0 : 2 } };
    const page = { clips: [lower, peer], tracks: [tracks[0], { ...tracks[1], mute: kind === "muted track" }] };
    expect(automationOrder(page, [lower])).toMatchObject({ front: true, back: false, status: "In front" });
    expect(automationOrder(page, [peer])).toMatchObject({ front: false, back: true, status: "" });
    const { lanes } = projectClips({ ...page, tracks, clips: [lower, { ...peer, track: 1 }], audioAssets: [] }, 120);
    expect(clipAtDrawCell(lanes[0], { trackIndex: 0, tick: 480 })?.id).toBe(kind === "muted track" ? 2 : 1);
  }
});

it("orders all cut fragments as one layer while describing only the inspected interval", () => {
  const first = sweep(1, 10);
  const second = sweep(2, 10, 960);
  const other = sweep(3, 20, 960);
  const page = { clips: [other, second, first], tracks };
  expect(automationOrder(page, [first])).toEqual({ ids: [1], front: true, back: false, status: "" });
  expect(automationOrder(page, [first, other])).toMatchObject({ front: false, back: false });
  expect(automationOrder(page, [second])).toMatchObject({ front: true, back: false, status: "Behind 3" });
});

it("enables only moves that change an overlapping pair, even for 10,000 stacked clips", () => {
  const clips = Array.from({ length: 10_000 }, (_, i) => sweep(i, i));
  const page = { clips, tracks };
  expect(automationOrder(page, clips.slice(5000))).toMatchObject({ front: false, back: true });
  expect(automationOrder(page, clips.slice(0, 5000))).toMatchObject({ front: true, back: false });
});

it("matches a pairwise ordering model for 500 small songs", () => {
  let seed = 1322;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  };
  for (let song = 0; song < 500; song++) {
    const clips = Array.from({ length: 1 + random(24) }, (_, i) => {
      const rank = Math.floor(i / 2);
      const clip = sweep(i, rank, random(8) * 240 + (i % 2) * 2880, 1 + random(2));
      clip.content.lengthTicks = (1 + random(4)) * 240;
      clip.content.target.channel = 1 + rank % 2;
      clip.content.pointCount = random(3);
      clip.muted = random(3) === 0;
      return clip;
    });
    const selection = clips.filter((_, i) => i === 0 || random(3) === 0);
    const layers = new Set(selection.map(c => c.content.priority));
    let front = false, back = false;
    for (const a of clips) for (const b of clips) {
      if (!layers.has(a.content.priority) || layers.has(b.content.priority) ||
        a.content.target.channel !== b.content.target.channel ||
        a.startTick >= b.startTick + b.content.lengthTicks || b.startTick >= a.startTick + a.content.lengthTicks) continue;
      front ||= a.content.priority < b.content.priority;
      back ||= a.content.priority > b.content.priority;
    }
    expect(automationOrder({ clips, tracks }, selection), `song ${song}`).toMatchObject({ front, back });
  }
});
