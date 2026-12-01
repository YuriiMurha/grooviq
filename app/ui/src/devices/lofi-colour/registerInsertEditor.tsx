import type { InsertEditorRegistration } from "../../mixer/insertEditorRegistry";
import { LofiColourEditor } from "./LofiColourEditor";

export const insertEditorRegistration = {
  effectId: "lofi_colour",
  render: (editor, { trackName }, key) => <LofiColourEditor key={key} editor={editor} trackName={trackName} />,
} satisfies InsertEditorRegistration;
