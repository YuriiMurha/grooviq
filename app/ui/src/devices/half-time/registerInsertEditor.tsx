import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { EFFECT } from "./halfTime";
import { HalfTimeEditor } from "./HalfTimeEditor";

export const insertEditorRegistration = {
  effectId: EFFECT,
  render: (editor, context, key) => <HalfTimeEditor key={key} editor={editor} {...context} />,
} satisfies InsertEditorRegistration;
