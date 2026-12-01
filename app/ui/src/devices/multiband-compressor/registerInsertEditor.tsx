import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { MultibandInsertEditor } from "./MultibandInsertEditor";

export const insertEditorRegistration = {
  effectId: "ott",
  render: (editor, { trackName, sampleRate }, key) => (
    <MultibandInsertEditor key={key} editor={editor} trackName={trackName} sampleRate={sampleRate} />
  ),
} satisfies InsertEditorRegistration;
