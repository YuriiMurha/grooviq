import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { MountedAlgorithmicReverb } from "./MountedAlgorithmicReverb";
import { ALGORITHMIC_REVERB_EFFECT_ID } from "./algorithmicReverbParams";

export const insertEditorRegistration = {
  effectId: ALGORITHMIC_REVERB_EFFECT_ID,
  render: (editor, { trackName }, key) => (
    <MountedAlgorithmicReverb key={key} editor={editor} trackName={trackName} />
  ),
} satisfies InsertEditorRegistration;
