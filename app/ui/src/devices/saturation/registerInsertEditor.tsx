import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { MountedSaturation } from "./MountedSaturation";
import { SATURATION_EFFECT_ID } from "./saturationParams";

export const insertEditorRegistration = {
  effectId: SATURATION_EFFECT_ID,
  render: (editor, { trackName }, key) => (
    <MountedSaturation key={key} editor={editor} trackName={trackName} />
  ),
} satisfies InsertEditorRegistration;
