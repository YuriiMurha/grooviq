import type { ReactNode } from "react";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { BitcrusherEditor } from "../bitcrusher/BitcrusherEditor";
import { MountedCharacterDelay } from "../character-delay/MountedCharacterDelay";
import { CHARACTER_DELAY_EFFECT_ID } from "../character-delay/characterDelayParams";
import { DrumShaperEditor } from "../drum-shaper/DrumShaperEditor";
import { FattenerEditor } from "../fattener/FattenerEditor";

export function renderBuiltinInsertEditor(
  editor: MixerPanelInsertEditor,
  context: Readonly<{ trackName: string; bpm: number; sampleRate: number }>,
): ReactNode {
  const { effectId, generation, track, insert } = editor.detail;
  const key = `${generation}:${track}:${insert}`;
  switch (effectId) {
    case "bitcrusher":
      return <BitcrusherEditor key={key} editor={editor} trackName={context.trackName} sampleRate={context.sampleRate} />;
    case "drum_shaper":
      return <DrumShaperEditor key={key} {...editor} />;
    case "fattener":
      return <FattenerEditor key={key} editor={editor} trackName={context.trackName} sampleRate={context.sampleRate} />;
    case CHARACTER_DELAY_EFFECT_ID:
      return <MountedCharacterDelay key={key} editor={editor} {...context} />;
    default:
      return null;
  }
}
