import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { FattenerEditor } from "./FattenerEditor";

export const insertEditorRegistration = {
  effectId: "fattener",
  render: (editor, { trackName, sampleRate }, key) => (
    <FattenerEditor key={key} editor={editor} trackName={trackName} sampleRate={sampleRate} />
  ),
} satisfies InsertEditorRegistration;
