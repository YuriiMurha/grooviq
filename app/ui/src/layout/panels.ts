/** The channel the piano roll shows: the selected one, else the first. */
export function rollTarget(selected: number | null, channels: number[]): number | null {
  if (selected !== null && channels.includes(selected)) return selected;
  return channels[0] ?? null;
}
