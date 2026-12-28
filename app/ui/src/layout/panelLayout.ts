import { TRACK_HEIGHT } from "../playlist/viewport";
import { openRowMinimum } from "../rack/rackLayout";

/** Reserve a complete track under the measured toolbar and both rulers. */
export function playlistMinimum(chrome: number) {
  if (!Number.isFinite(chrome) || chrome < 0) throw new RangeError("Invalid Playlist measurements");
  return Math.ceil(chrome + TRACK_HEIGHT);
}

export function editorFrame(compact: boolean) {
  const title = compact ? 32 : 38;
  const inset = 6;
  const grip = 9;
  const velocity = compact ? 36 : 48;
  const { plate, editor } = openRowMinimum(compact);
  return { title, inset, velocity, grip, minimum: title + 2 * inset + plate + editor };
}
