import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { BitcrusherEditor } from "./BitcrusherEditor";

export const insertEditorRegistration = {
  effectId: "bitcrusher",
  render: (editor, { trackName, sampleRate }, key) => (
    <BitcrusherEditor key={key} editor={editor} trackName={trackName} sampleRate={sampleRate} />
  ),
} satisfies InsertEditorRegistration;
