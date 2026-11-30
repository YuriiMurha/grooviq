import { generatedWav, project } from "../e2e/fixture";
import type { MockProject } from "../e2e/mockTauri";
import type { PatternContent } from "../src/api/arrangement";

export const CLIP_COUNT = 10_000;
export const TRACK_COUNT = 128;
export const GROUP_ROWS = 20;
export const GROUP_COLUMNS = 50;
export const EDIT_COLUMNS = 10;
export const DRAW_ROWS = 10;
export const DRAW_COLUMNS = 5;
export const BAR = 3840;
export const SNAP = BAR / 4;
export const ROW_HEIGHT = 64;
export const EDIT_START = 36 * BAR;
const FIRST_TRACK = 100;
const FIRST_CLIP = 1_000;
const ASSET = 500;
const SAMPLE_RATE = 8_000;
const SOURCE_FRAMES = 8_000;

type SeedClip = NonNullable<MockProject["arrangement"]>["clips"][number];

export const trackId = (row: number) => FIRST_TRACK + row;

function pattern(id: number, row: number, startTick: number, lengthTicks: number): SeedClip & { content: PatternContent } {
  return { id, track: trackId(row), name: `Pattern ${id}`, startTick, muted: false,
    content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks } };
}

export const groupClips = Array.from({ length: GROUP_ROWS * GROUP_COLUMNS }, (_, index) =>
  pattern(FIRST_CLIP + index, Math.floor(index / GROUP_COLUMNS), BAR + index % GROUP_COLUMNS * 480, 240));

export const resizeClips = Array.from({ length: GROUP_ROWS * EDIT_COLUMNS }, (_, index) =>
  pattern(2_000 + index, Math.floor(index / EDIT_COLUMNS), EDIT_START + index % EDIT_COLUMNS * BAR + SNAP, 2 * SNAP));

const mixedClips = Array.from({ length: GROUP_ROWS }, (_, row): SeedClip[] => [{
  id: 2_200 + row * 2, track: trackId(row), name: `Waveform ${row + 1}`, startTick: 0, muted: false,
  content: { type: "audio", asset: ASSET, sourceStart: 0, sourceEnd: SOURCE_FRAMES, gain: 1, reverse: false, fadeIn: 0, fadeOut: 0 },
}, {
  id: 2_201 + row * 2, track: trackId(row), name: `Automation ${row + 1}`, startTick: 2 * SNAP, muted: false,
  content: { type: "automation", target: { type: "channelVolume", channel: 1 }, priority: 12_000 + row,
    offsetTick: 0, lengthTicks: SNAP, points: [
      { tick: 0, value: 0.75, mode: "linear" },
      { tick: SNAP / 2, value: 1, mode: "hold" },
      { tick: SNAP, value: 0.5, mode: "linear" },
    ] },
}]).flat();

const foreground = [...groupClips, ...resizeClips, ...mixedClips];
const background = Array.from({ length: CLIP_COUNT - foreground.length }, (_, index) =>
  pattern(FIRST_CLIP + foreground.length + index, index % TRACK_COUNT, 80 * BAR + Math.floor(index / TRACK_COUNT) * BAR, BAR));

const tracks = Array.from({ length: TRACK_COUNT }, (_, row) =>
  ({ id: trackId(row), name: `Track ${row + 1}`, color: row % 6, mute: false }));
export const seedClips = [...foreground, ...background];
export const FIRST_DRAW_ID = 20_000;

export const playlistProject = project(["Generated tone"], {}, {
  name: "Dense playlist timing",
  nextId: FIRST_DRAW_ID,
  playMode: "song",
  arrangement: { tracks, clips: seedClips, loopRegion: null, audioAssets: [{
    id: ASSET, sample: { path: "/qa/sounds/playlist-tone.wav", file: "playlist-tone.wav" },
    sourceRate: SAMPLE_RATE, sourceFrames: SOURCE_FRAMES, originalTempo: null, originalKey: null,
  }] },
  arrangementMedia: { [ASSET]: generatedWav({ rate: SAMPLE_RATE,
    samples: Array.from({ length: SOURCE_FRAMES }, (_, frame) => (frame % 80 - 40) * 500) }) },
});
