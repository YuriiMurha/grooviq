import { describe, expect, it } from "vitest";
import type { ClipSummary } from "../api/arrangement";
import { heardSongTick, songPlayhead } from "./songPlayhead";

const tracks = [
  { id: 8, name: "A", color: 0, mute: false },
  { id: 3, name: "B", color: 0, mute: true },
];
const clip = (id: number, startTick: number, lengthTicks: number, offsetTick = 0, pattern = 0): ClipSummary => ({
  id, startTick, track: 8, name: "", muted: false, content: { type: "pattern", pattern, offsetTick, lengthTicks },
});
const arrangement = (clips: ClipSummary[]) => ({ tracks, clips, total: clips.length });

describe("selected pattern playhead in Song mode", () => {
  it("hides the cursor for other patterns, non-pattern clips, mutes and missing tracks", () => {
    const song = arrangement([
      clip(1, 0, 960, 0, 1),
      { ...clip(2, 0, 960), muted: true },
      { ...clip(3, 0, 960), track: 3 },
      { ...clip(4, 0, 960), track: 99 },
      { ...clip(5, 0, 960), content: { type: "audio", asset: 0, sourceStart: 0, sourceEnd: 10,
        gain: 1, reverse: false, fadeIn: 0, fadeOut: 0 } },
    ]);
    expect(songPlayhead(song, 0, 16).stepAt(480)).toBeNull();
    expect(songPlayhead(song, 1, 16).stepAt(480)).toBe(2);
    expect(songPlayhead(song, 2, 16).tickAt(480)).toBeNull();
  });

  it("wraps at the source length after applying an off-grid onset and offset", () => {
    const cursor = songPlayhead(arrangement([clip(0, 541, 2000, 1439)]), 0, 3);
    expect(cursor.stepAt(540n)).toBeNull();
    expect(cursor.tickAt(541)).toBe(719);
    expect(cursor.stepAt(541n)).toBe(2);
    expect(cursor.tickAt(542)).toBe(0);
    expect(cursor.tickAt(1501.75)).toBe(239.75);
    expect(cursor.stepAt(1501.75)).toBe(0);
    expect(cursor.stepAt(1502)).toBe(1);
    expect(cursor.tickAt(2540)).toBe(558);
    expect(cursor.stepAt(2541)).toBeNull();
  });

  it("resolves gaps, touching clips and backward seeks without carrying the last phase", () => {
    const cursor = songPlayhead(arrangement([clip(3, 732, 60), clip(2, 240, 240, 720), clip(1, 0, 240)]), 0, 16);
    expect([239, 240, 479, 480, 731, 732, 240, 0].map(cursor.stepAt))
      .toEqual([0, 3, 3, null, null, 0, 3, 0]);
    expect(cursor.tickAt(2n ** 64n - 1n)).toBeNull();
  });

  it("shows the latest audible onset, breaking ties by ID, and resumes the covered clip", () => {
    const cursor = songPlayhead(arrangement([
      clip(9, 100, 20, 960), clip(1, 0, 800), clip(7, 100, 200, 480),
      { ...clip(10, 105, 300), muted: true }, clip(2, 250, 150, 1000),
    ]), 0, 8);
    expect([99, 100, 110, 120, 249, 250, 399, 400, 800].map(cursor.tickAt))
      .toEqual([99, 960, 970, 500, 629, 1000, 1149, 400, null]);
  });

  it("does not display partial arrangements or an invalid source period", () => {
    const song = arrangement([clip(1, 0, 960)]);
    expect(songPlayhead({ ...song, total: 2 }, 0, 16).tickAt(1)).toBeNull();
    expect(songPlayhead(song, 0, 0).tickAt(1)).toBeNull();
  });

  it("resolves 10,000 nested clips through their starts and ends in either direction", () => {
    const clips = Array.from({ length: 10_000 }, (_, i) => clip(i, i, 20_000 - 2*i, 3*i));
    const cursor = songPlayhead(arrangement(clips.reverse()), 0, 16);
    for (let tick = 19_999; tick >= 0; --tick) {
      const index = Math.min(tick, 19_999 - tick);
      const expected = (tick + 2 * index) % 3840;
      if (cursor.tickAt(tick) !== expected) throw new Error(`Wrong source tick at ${tick}`);
    }
    expect(cursor.stepAt(20_000)).toBeNull();
  });
});

describe("heard Song position", () => {
  const loop = { startTick: 960, endTick: 2880, enabled: true };

  it("keeps the audible tail after wrap, then switches clips at the heard loop boundary", () => {
    const cursor = songPlayhead(arrangement([
      clip(1, 0, 960, 720), clip(2, 960, 240), clip(3, 2640, 240, 1200),
    ]), 0, 16);
    const heard = heardSongTick(970n, 24, loop, true);
    expect(heard).toBe(2866);
    expect(cursor.stepAt(heard)).toBe(5);
    expect(cursor.stepAt(heardSongTick(984n, 24, loop, true))).toBe(0);
    expect(cursor.stepAt(heardSongTick(2881.5, 0, loop, true))).toBe(0);
  });

  it("wraps even when latency exceeds a period or crosses song zero", () => {
    expect(heardSongTick(962n, 3845, loop, true)).toBe(2877);
    expect(heardSongTick(2n, 5, { ...loop, startTick: 0 }, true)).toBe(2877);
  });

  it("does not invent a previous pass on a fresh start, seek or disabled loop", () => {
    expect(heardSongTick(970n, 24, loop, false)).toBe(960);
    expect(heardSongTick(970n, 24, { ...loop, enabled: false }, true)).toBe(946);
    expect(heardSongTick(10n, 24, null, false)).toBe(0);
  });
});
