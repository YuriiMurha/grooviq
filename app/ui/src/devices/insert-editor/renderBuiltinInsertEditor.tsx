import type { ReactNode } from "react";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { DrumShaperEditor } from "../drum-shaper/DrumShaperEditor";
import { FattenerEditor } from "../fattener/FattenerEditor";

export function renderBuiltinInsertEditor(
  editor: MixerPanelInsertEditor,
  context: Readonly<{ trackName: string; bpm: number; sampleRate: number }>,
): ReactNode {
  const { effectId, generation, track, insert } = editor.detail;
  const key = `${generation}:${track}:${insert}`;
  switch (effectId) {
    case "drum_shaper":
      return <DrumShaperEditor key={key} {...editor} />;
    case "fattener":
      return <FattenerEditor key={key} editor={editor} trackName={context.trackName} sampleRate={context.sampleRate} />;
    default:
      return null;
  }
}
