import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { DrumShaperEditor } from "./DrumShaperEditor";

export const insertEditorRegistration = {
  effectId: "drum_shaper",
  render: (editor, _context, key) => <DrumShaperEditor key={key} {...editor} />,
} satisfies InsertEditorRegistration;
