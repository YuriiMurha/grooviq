import { TRACK_HEIGHT } from "../playlist/viewport";

export const NOTE_MIN = 112;
const RACK_MIN = 80;

export type PanelChrome = Readonly<{
  rackHeader: number; firstRackRow: number; rackPadding: number;
  rollHeader: number; tools: number; velocity: number;
  playlistChrome: number;
}>;

/** Round up measured chrome so fractional toolbar heights never clip the final note. */
export function panelMinimums(chrome: PanelChrome) {
  for (const value of Object.values(chrome)) {
    if (!Number.isFinite(value) || value < 0) throw new RangeError("Panel geometry must be finite and nonnegative");
  }
  return {
    rack: Math.max(RACK_MIN, Math.ceil(chrome.rackHeader + chrome.firstRackRow + chrome.rackPadding)),
    roll: Math.ceil(chrome.rollHeader + chrome.tools + chrome.velocity + NOTE_MIN),
    playlist: Math.ceil(chrome.playlistChrome + TRACK_HEIGHT),
  };
}
