import { useSyncExternalStore } from "react";
import type { BlockSound } from "./blocks";
import { sourceFrame, timeFrame, type FrameRange } from "./blockView";
import type { PreviewCursor } from "./usePreview";

export function PreviewLine({ cursor, sound, view }: { cursor: PreviewCursor; sound: BlockSound; view?: FrameRange }) {
  const frame = useSyncExternalStore(cursor.subscribe, cursor.read);
  if (frame === null) return null;
  const at = view ? timeFrame(sound, frame) : frame;
  if (view && (at < view.start || at >= view.end || sourceFrame(sound, at) !== frame)) return null;
  const x = view ? (at - view.start) / (view.end - view.start) : at / sound.frames;
  return <i className="preview-line" aria-hidden="true" style={{ left: 100 * x + "%" }} />;
}
