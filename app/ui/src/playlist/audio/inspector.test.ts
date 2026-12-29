import { describe, expect, it } from "vitest";
import type { AudioContent } from "../../api/arrangement";
import { advanceSliderStamp, audioInspectorEdit, audioInspectorInfo, formatFade, sliderDraftAt, type SliderDraft } from "./inspector";

const content: AudioContent = {
  type: "audio", asset: 4, sourceStart: 22050, sourceEnd: 66150,
  gain: 0.75, reverse: false, fadeIn: 441, fadeOut: 882,
};
const clip = { id: 5, startTick: 960, content };
const asset = { sourceRate: 44100, sourceFrames: 88200, originalTempo: 99.5, originalKey: { root: 1, scale: "minor" } };

describe("audio inspector edits", () => {
  it("carries a later adjustment only over its own accepted revision", () => {
    const sent = { generation: 1, revision: 3 };
    const accepted = { ...sent, revision: 4 };
    expect(advanceSliderStamp(sent, sent, accepted)).toEqual(accepted);
    expect(advanceSliderStamp(sent, sent, { ...accepted, generation: 2 })).toBe(sent);
    expect(advanceSliderStamp(sent, accepted, { ...accepted, revision: 5 })).toBe(sent);
    expect(advanceSliderStamp(accepted, accepted, sent)).toBe(accepted);
  });

  it("only carries a draft forward for the same slider and arrangement revision", () => {
    const stamp = { generation: 1, revision: 3 };
    const draft: SliderDraft = { field: "fadeIn", value: 10, stamp };
    expect(sliderDraftAt(draft, "fadeIn", stamp)).toBe(draft);
    expect(sliderDraftAt(draft, "fadeOut", stamp)).toBeNull();
    expect(sliderDraftAt(draft, "fadeIn", { ...stamp, revision: 4 })).toBeNull();
    expect(sliderDraftAt(draft, "fadeIn", { ...stamp, generation: 2 })).toBeNull();
  });

  it.each([[1.25, 1.25], [-1, 0], [3, 2]])("maps gain %s to %s, preserving the clip and source bounds", (input, gain) => {
    expect(audioInspectorEdit(clip, { field: "gain", value: input })).toEqual({
      kind: "resize", clip: 5, startTick: 960, content: { ...content, gain },
    });
  });

  it.each(["fadeIn", "fadeOut"] as const)("maps %s to integer frames within the trimmed length", field => {
    for (const [value, frames] of [[-5, 0], [500.6, 501], [44100, 44100], [88200, 44100]]) {
      expect(audioInspectorEdit(clip, { field, value })).toEqual({
        kind: "resize", clip: 5, startTick: 960, content: { ...content, [field]: frames },
      });
    }
  });

  it("sets reverse in either direction without swapping physical source bounds or fades", () => {
    for (const reverse of [true, false]) {
      expect(audioInspectorEdit({ ...clip, content: { ...content, reverse: !reverse } }, { field: "reverse", value: reverse })).toEqual({
        kind: "resize", clip: 5, startTick: 960, content: { ...content, reverse },
      });
    }
  });

  it("skips a displayed gain that already matches the stored single-precision value", () => {
    const saved = { ...clip, content: { ...content, gain: Math.fround(1.96) } };
    expect(audioInspectorEdit(saved, { field: "gain", value: 1.96 })).toBeNull();
    expect(audioInspectorEdit(saved, { field: "gain", value: 1.95 })).toMatchObject({ content: { gain: 1.95 } });
  });

  it("skips unchanged and non-finite values", () => {
    expect(audioInspectorEdit(clip, { field: "reverse", value: false })).toBeNull();
    expect(audioInspectorEdit(clip, { field: "gain", value: 0.75 })).toBeNull();
    expect(audioInspectorEdit(clip, { field: "fadeIn", value: 441.1 })).toBeNull();
    expect(audioInspectorEdit(clip, { field: "gain", value: NaN })).toBeNull();
    expect(audioInspectorEdit(clip, { field: "fadeOut", value: Infinity })).toBeNull();
  });
});

describe("audio inspector display", () => {
  it("displays frames as milliseconds at the source rate", () => {
    expect(formatFade(441, 44100)).toBe("10 ms");
    expect(formatFade(1, 44100)).toBe("0.023 ms");
    expect(formatFade(44100, 44100)).toBe("1000 ms");
    expect(formatFade(480, 48000)).toBe("10 ms");
  });

  it("uses the asset's 48 kHz rate for seconds", () => {
    expect(audioInspectorInfo({ ...content, sourceEnd: content.sourceStart + 48000 },
      { ...asset, sourceRate: 48000 }, 120, 4, 4).seconds).toBe("1 s");
  });

  it("keeps one second of audio at 44.1 kHz while the timeline duration changes with tempo and meter", () => {
    expect(audioInspectorInfo(content, asset, 120, 4, 4)).toEqual({
      seconds: "1 s", musicalLength: "2 beats · 0.5 bars", originalTempo: "99.5 BPM", originalKey: "C# minor",
    });
    expect(audioInspectorInfo(content, asset, 137.1, 4, 4)).toMatchObject({
      seconds: "1 s", musicalLength: "2.285 beats · 0.571 bars",
    });
    expect(audioInspectorInfo(content, asset, 120, 3, 8)).toMatchObject({
      seconds: "1 s", musicalLength: "4 beats · 1.333 bars",
    });
  });

  it("displays absent tempo and key as em dashes", () => {
    expect(audioInspectorInfo(content, { ...asset, originalTempo: null, originalKey: null }, 120, 4, 4))
      .toMatchObject({ originalTempo: "—", originalKey: "—" });
  });
});
