import { patternPlacement } from "./patternDrop";
import { describe, expect, it } from "vitest";
import { clipAtDrawCell, drawPlacement, moveDrawCell, startDrawCell } from "./drawCursor";
import { MAX_SONG_TICKS } from "./geometry";
import { PatternGesture } from "./gesture";
import type { RenderClip } from "./viewport";

const view = { width: 400, height: 128, tickWidth: 0.05, rowHeight: 64, scrollTick: 0, scrollTrack: 0 };
const guard = { pointerId: 0, stamp: { generation: 1, revision: 3 }, replacements: 2 };
const source = { id: 8, name: "Current pattern", steps: 12 };

describe("Playlist Draw cursor", () => {
  it("starts on a real snap cell in the viewport, including the first empty row", () => {
    expect(startDrawCell(view, 0, 960)).toEqual({ tick: 0, trackIndex: 0 });
    expect(startDrawCell({ ...view, scrollTick: 100, scrollTrack: 1.2 }, 3, 960))
      .toEqual({ tick: 960, trackIndex: 2 });
  });

  it("moves by the current snap and admits only one new track row", () => {
    const start = { tick: 1920, trackIndex: 0 };
    expect(moveDrawCell(start, "ArrowRight", 2, 960)).toEqual({ tick: 2880, trackIndex: 0 });
    expect(moveDrawCell(start, "ArrowLeft", 2, 480)).toEqual({ tick: 1440, trackIndex: 0 });
    expect(moveDrawCell(start, "ArrowUp", 2, 960)).toEqual(start);
    expect(moveDrawCell({ ...start, trackIndex: 1 }, "ArrowDown", 2, 960)).toEqual({ tick: 1920, trackIndex: 2 });
    expect(moveDrawCell({ ...start, trackIndex: 2 }, "ArrowDown", 2, 960)).toEqual({ tick: 1920, trackIndex: 2 });
    expect(moveDrawCell({ ...start, trackIndex: 255 }, "ArrowDown", 256, 960)).toEqual({ tick: 1920, trackIndex: 255 });
    expect(moveDrawCell({ tick: 0, trackIndex: 0 }, "ArrowLeft", 0, 960)).toEqual({ tick: 0, trackIndex: 0 });
    expect(moveDrawCell({ tick: MAX_SONG_TICKS - 960, trackIndex: 0 }, "ArrowRight", 0, 960))
      .toEqual({ tick: MAX_SONG_TICKS - 960, trackIndex: 0 });
  });

  it("finds the last painted clip of any type at the snap onset and excludes its end", () => {
    const pattern: RenderClip = { id: 1, name: "Pattern", kind: "pattern", trackIndex: 0, startTick: 0, lengthTicks: 3840, ink: 0, muted: false };
    const audio: RenderClip = { ...pattern, id: 2, kind: "audio", startTick: 960, lengthTicks: 1920 };
    const automation: RenderClip = { ...pattern, id: 3, kind: "automation", startTick: 1920, lengthTicks: 960 };
    const clips = [pattern, audio, automation];
    expect(clipAtDrawCell(clips, { tick: 960, trackIndex: 0 })).toEqual(audio);
    expect(clipAtDrawCell(clips, { tick: 1920, trackIndex: 0 })).toEqual(automation);
    expect(clipAtDrawCell(clips, { tick: 2880, trackIndex: 0 })).toEqual(pattern);
    expect(clipAtDrawCell(clips, { tick: 3840, trackIndex: 0 })).toBeNull();
    expect(clipAtDrawCell(clips, { tick: 1920, trackIndex: 1 })).toBeNull();
  });

  it("uses the current pattern and meter and batches the first clip with its track", () => {
    const clip = drawPlacement(source, patternPlacement(1441, 0, [], 720, 2880, source.steps));
    const gesture = new PatternGesture({ ...guard, kind: "place", originTick: 1441, originTrack: 0, quantum: 720, tracks: [], clip });
    expect(gesture.take(guard)).toEqual([
      { kind: "createTrack", name: "Track 1", color: 0 },
      { kind: "createClipOnCreatedTrack", trackOperation: 0, name: source.name, startTick: 1440, muted: false,
        content: { type: "pattern", pattern: 8, offsetTick: 0, lengthTicks: 2880 } },
    ]);
  });

  it.each([
    [3840, 16, 3840], [3840, 24, 7680], [3840, 64, 15360],
    [3360, 16, 6720], [3360, 24, 6720], [3360, 64, 16800],
  ])("fits a %i-tick meter and %i steps into %i ticks, even at the song end", (barTicks, steps, lengthTicks) => {
    const clip = drawPlacement(source, patternPlacement(MAX_SONG_TICKS, 1, [[], []], barTicks / 4, barTicks, steps));
    expect(clip.content.lengthTicks).toBe(lengthTicks);
    expect(clip.startTick).toBe(MAX_SONG_TICKS - lengthTicks);
  });

  it("uses stable existing track ids and refuses a placement captured before replacement", () => {
    const clip = drawPlacement(source, patternPlacement(MAX_SONG_TICKS, 1, [[], []], 960, 3840, source.steps));
    const input = { ...guard, kind: "place" as const, originTick: clip.startTick, originTrack: 1, quantum: 960,
      tracks: [{ id: 3 }, { id: 27 }], clip };
    expect(new PatternGesture(input).take(guard)).toEqual([
      { kind: "createClip", track: 27, name: source.name, startTick: 38_396_160, muted: false,
        content: { type: "pattern", pattern: 8, offsetTick: 0, lengthTicks: 3840 } },
    ]);
    expect(new PatternGesture(input).take({ ...guard, replacements: 3 })).toBeNull();
    expect(new PatternGesture(input).take({ ...guard, stamp: { generation: 1, revision: 4 } })).toBeNull();
  });
});
