import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { MountedCharacterDelay } from "./MountedCharacterDelay";
import { CHARACTER_DELAY_EFFECT_ID } from "./characterDelayParams";

export const insertEditorRegistration = {
  effectId: CHARACTER_DELAY_EFFECT_ID,
  render: (editor, context, key) => <MountedCharacterDelay key={key} editor={editor} {...context} />,
} satisfies InsertEditorRegistration;
