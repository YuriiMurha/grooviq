import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { MountedShimmerReverb } from "./MountedShimmerReverb";
import { SHIMMER_REVERB_EFFECT_ID } from "./shimmerReverbParams";

export const insertEditorRegistration = {
  effectId: SHIMMER_REVERB_EFFECT_ID,
  render: (editor, { trackName }, key) => (
    <MountedShimmerReverb key={key} editor={editor} trackName={trackName} />
  ),
} satisfies InsertEditorRegistration;
