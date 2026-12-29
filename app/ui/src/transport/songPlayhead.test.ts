import { describe, expect, it } from "vitest";
import type { ClipSummary } from "../api/arrangement";
import { heardSongTick, songPlayhead, SongReader } from "./songPlayhead";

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

describe("shared Song reader", () => {
  const song = { ...arrangement([clip(0, 0, 5000)]), generation: 1, revision: 1, loopRegion: null };
  const frame = (tick: number, id = 0n, delay = 0) => ({
    positionTicks: BigInt(tick), playing: true, appliedSeekId: id, outputLatencyFrames: delay * 25,
  });

  it("keeps a built index on guard changes but reindexes changed clips or track mutes", () => {
    const reader = new SongReader();
    let scans = 0;
    const clips = new Proxy(song.clips, {
      get(rows, key, receiver) {
        if (key === Symbol.iterator) scans++;
        return Reflect.get(rows, key, receiver);
      },
    });
    reader.update({ ...song, clips }, 0, 16);
    expect(reader.read(frame(10), 120, 48000)?.tick).toBe(10);
    expect(scans).toBe(1);
    reader.update({ ...song, clips, revision: 2 }, 0, 16);
    expect(reader.read(frame(20), 120, 48000)?.tick).toBe(20);
    expect(scans).toBe(1);
    reader.update({ ...song, revision: 3, clips: [clip(1, 50, 90)] }, 0, 16);
    expect(reader.read(frame(20), 120, 48000)).toBeNull();
    reader.update({ ...song, clips }, 0, 16);
    expect(reader.read(frame(20), 120, 48000)?.tick).toBe(20);
    reader.update({ ...song, clips, tracks: tracks.map(t => ({ ...t, mute: true })) }, 0, 16);
    expect(reader.read(frame(20), 120, 48000)).toBeNull();
    expect(scans).toBe(3);
    reader.update({ ...song, clips }, 0, 16);
    expect(reader.read(frame(20), 120, 48000)?.tick).toBe(20);
    const before = scans;
    reader.update({ ...song, clips, generation: 2 }, 0, 16);
    expect(reader.read(frame(20), 120, 48000)?.tick).toBe(20);
    expect(scans).toBe(before + 1);
    reader.update({ ...song, clips, generation: 2, total: clips.length + 1 }, 0, 16);
    expect(reader.read(frame(20), 120, 48000)).toBeNull();
  });

  it("indexes only when playing and only once for both consumers per revision", () => {
    let reads = 0;
    const watched = { ...song, get clips() { reads++; return song.clips; } };
    const reader = new SongReader();
    reader.update(watched, 0, 16);
    reader.update({ ...song, revision: 2, get clips() { reads++; return song.clips; } }, 0, 16);
    expect(reader.read({ ...frame(10), playing: false }, 120, 48000)).toBeNull();
    expect(reads).toBe(0);
    expect(reader.read(frame(10), 120, 48000)?.tick).toBe(10);
    const built = reads;
    expect(built).toBeGreaterThan(0);
    expect(reader.read(frame(10), 120, 48000, 5.5)?.tick).toBe(15.5);
    expect(reads).toBe(built);
    reader.update(watched, 1, 16);
    expect(reader.read(frame(10), 120, 48000)).toBeNull();
    reader.update({ ...song, generation: 2, clips: [clip(1, 5, 400, 244)] }, 0, 1);
    expect(reader.read(frame(10), 120, 48000)?.tick).toBe(9);
    reader.update(null, 0, 1);
    expect(reader.read(frame(10), 120, 48000)).toBeNull();
  });

  it("uses the actual clip start through overlaps and extrapolates across a gap", () => {
    const reader = new SongReader();
    reader.update({ ...song, ...arrangement([clip(1, 50, 90, 300), clip(2, 70, 5), clip(3, 150, 100)]) }, 0, 16);
    expect(reader.read(frame(50), 120, 48000)).toEqual({ tick: 300, elapsed: 0 });
    expect(reader.read(frame(70), 120, 48000)).toEqual({ tick: 0, elapsed: 0 });
    expect(reader.read(frame(75), 120, 48000)).toEqual({ tick: 325, elapsed: 25 });
    expect(reader.read(frame(139), 120, 48000, 1)).toBeNull();
    expect(reader.read(frame(139), 120, 48000, 12.5)).toEqual({ tick: 1.5, elapsed: 1.5 });
  });

  it("keeps a seek boundary until its audio catches up even across an immediate loop wrap", () => {
    const reader = new SongReader();
    reader.update({ ...song, loopRegion: { enabled: true, startTick: 960, endTick: 1920 } }, 0, 16);
    reader.admittedSeek(4n, 1900);
    const at = (tick: number) => {
      const packet = frame(tick, 4n, 30);
      reader.observe(packet);
      return reader.read(packet, 120, 48000);
    };
    expect(at(1902)).toEqual({ tick: 1900, elapsed: -1 });
    expect(at(965)).toEqual({ tick: 1900, elapsed: -1 });
    expect(at(975)).toEqual({ tick: 1905, elapsed: 5 });
    expect(at(995)).toEqual({ tick: 965, elapsed: 5 });
  });

  it("restarts at the beginning after a stop at song end", () => {
    const reader = new SongReader();
    reader.update(song, 0, 16);
    reader.observe({ ...frame(5000), playing: false });
    reader.observe(frame(20));
    expect(reader.read(frame(20), 120, 48000)).toEqual({ tick: 20, elapsed: 20 });
  });

  it.each([
    { name: "stopped cursor", stopped: 1200, position: 1210, expected: 1200 },
    { name: "seek beyond the loop", seek: 3000, position: 1919, expected: 1919 },
    { name: "restart after the loop end", stopped: 2000, position: 965, expected: 960 },
    { name: "stop after a wrap", wrap: true, stopped: 960, position: 965, expected: 960 },
    { name: "new loop after a seek", seek: 1850, change: true, position: 1855, expected: 1835 },
  ])("respects the playback boundary on $name", ({ stopped, seek, wrap, change, position, expected }) => {
    const reader = new SongReader();
    const loopRegion = { enabled: true, startTick: 960, endTick: 1920 };
    reader.update({ ...song, loopRegion }, 0, 16);
    if (wrap) {
      reader.observe(frame(1910));
      reader.observe(frame(965));
    }
    if (stopped !== undefined) reader.observe({ ...frame(stopped), playing: false });
    if (seek !== undefined) reader.admittedSeek(1n, seek);
    if (change) {
      reader.observe(frame(1850, 1n));
      reader.update({ ...song, revision: 2, loopRegion: { ...loopRegion, startTick: 1000, endTick: 2000 } }, 0, 16);
    }
    const packet = frame(position, seek === undefined ? 0n : 1n, 20);
    reader.observe(packet);
    expect(reader.read(packet, 120, 48000)?.tick).toBe(expected);
  });

  it("ignores a torn seek receipt between matching packets", () => {
    const reader = new SongReader();
    reader.update(song, 0, 16);
    reader.observe(frame(1200, 7n));
    for (const packet of [frame(1300, 0n, 20), frame(1400, 7n, 20)]) {
      reader.observe(packet);
      expect(reader.read(packet, 120, 48000)?.tick).toBe(Number(packet.positionTicks) - 20);
    }
  });

  it("drops the old seek floor and pending target when enabling a loop", () => {
    const reader = new SongReader();
    const loop = { startTick: 960, endTick: 1920 };
    reader.update({ ...song, loopRegion: { ...loop, enabled: false } }, 0, 16);
    reader.admittedSeek(1n, 2400);
    reader.observe(frame(2400, 1n));
    reader.admittedSeek(2n, 2600);
    reader.update({ ...song, revision: 2, loopRegion: { ...loop, enabled: true } }, 0, 16);
    const first = frame(965, 1n, 20);
    reader.observe(first);
    expect(reader.read(first, 120, 48000)).toEqual({ tick: 960, elapsed: -1 });
    const applied = frame(1030, 2n, 20);
    reader.observe(applied);
    expect(reader.read(applied, 120, 48000)).toEqual({ tick: 1030, elapsed: -1 });
  });

  it("forgets previous wraps when only the loop end changes", () => {
    const reader = new SongReader();
    const loopRegion = { startTick: 960, endTick: 1920, enabled: true };
    reader.update({ ...song, loopRegion }, 0, 16);
    reader.observe(frame(1910));
    reader.observe(frame(965));
    expect(reader.read(frame(965, 0n, 20), 120, 48000)?.tick).toBe(1905);
    reader.update({ ...song, revision: 2, loopRegion: { ...loopRegion, endTick: 2400 } }, 0, 16);
    const packet = frame(970, 0n, 20);
    reader.observe(packet);
    expect(reader.read(packet, 120, 48000)).toEqual({ tick: 960, elapsed: -1 });
  });

  it("distinguishes a delayed wrap from a backward seek into a step", () => {
    const reader = new SongReader();
    reader.update({ ...song, loopRegion: { enabled: true, startTick: 1000, endTick: 2000 } }, 0, 16);
    const read = (tick: number, id = 0n) => {
      const packet = frame(tick, id, 20);
      reader.observe(packet);
      return reader.read(packet, 120, 48000);
    };
    expect(read(1010)).toEqual({ tick: 1000, elapsed: -1 });
    expect(read(1995)?.tick).toBe(1975);
    expect(read(1010)?.tick).toBe(1990);
    expect(read(1023)).toEqual({ tick: 1003, elapsed: 3 });
    read(1800);
    reader.admittedSeek(1n, 1005);
    expect(read(1010, 1n)).toEqual({ tick: 1005, elapsed: -1 });
    expect(read(1029, 1n)).toEqual({ tick: 1009, elapsed: 4 });
    expect(read(1290, 2n)).toEqual({ tick: 1290, elapsed: -1 });
    reader.admittedSeek(2n, 1240);
    expect(read(1291, 2n)).toEqual({ tick: 1271, elapsed: 31 });
  });
});
