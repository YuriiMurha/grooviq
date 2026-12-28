import { SYNTH_PRESETS } from "../api/notes";

/** A modified or unknown preset has no position in the factory list. Start
 * from the nearest end in the direction the person chose. */
export function adjacentPreset(current: string | null, direction: -1 | 1) {
  const index = SYNTH_PRESETS.findIndex(preset => preset === current);
  const count = SYNTH_PRESETS.length;
  if (index < 0) return SYNTH_PRESETS[direction === 1 ? 0 : count - 1];
  return SYNTH_PRESETS[(index + direction + count) % count];
}
