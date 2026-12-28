import { TRACK_HEIGHT } from "../playlist/viewport";
import { openRowMinimum } from "../rack/rackLayout";
import { isCompactWindow } from "./compactWindow";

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

/** Reconstruct the space with a regular transport before deciding. Testing the
 * enlarged workspace against the same threshold would alternate on every resize.
 * Below 890 px the project, transport and output already wrap for high zoom. */
export function shortTransport(width: number, area: number, playlist: number, toolbar: number, regular: number) {
  if (width < 890 || !isCompactWindow(width)) return false;
  const needed = editorFrame(true).minimum + 6 * openRowMinimum(true).other + playlist;
  return area + toolbar - regular < needed;
}
