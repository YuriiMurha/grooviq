import type { ReactNode } from "react";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { MountedAlgorithmicReverb } from "../algorithmic-reverb/MountedAlgorithmicReverb";
import { ALGORITHMIC_REVERB_EFFECT_ID } from "../algorithmic-reverb/algorithmicReverbParams";
import { MountedCharacterDelay } from "../character-delay/MountedCharacterDelay";
import { CHARACTER_DELAY_EFFECT_ID } from "../character-delay/characterDelayParams";
import { DrumShaperEditor } from "../drum-shaper/DrumShaperEditor";
import { FattenerEditor } from "../fattener/FattenerEditor";
import { LofiColourEditor } from "../lofi-colour/LofiColourEditor";
import { MultibandInsertEditor } from "../multiband-compressor/MultibandInsertEditor";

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
    case "lofi_colour":
      return <LofiColourEditor key={key} editor={editor} trackName={context.trackName} />;
    case ALGORITHMIC_REVERB_EFFECT_ID:
      return <MountedAlgorithmicReverb key={key} editor={editor} trackName={context.trackName} />;
    case CHARACTER_DELAY_EFFECT_ID:
      return <MountedCharacterDelay key={key} editor={editor} {...context} />;
    case "ott":
      return <MultibandInsertEditor key={key} editor={editor} trackName={context.trackName} sampleRate={context.sampleRate} />;
    default:
      return null;
  }
}
